"""
VoronCAM detector: finds spaghetti and other print failures in a camera picture.

A small HTTP service around ONNX Runtime. The model is the open failure detection model
from the Obico project (AGPL-3.0, github.com/TheSpaghettiDetective/obico-server). It is not
part of this image: it is downloaded once, checked against its SHA-256, and kept in /models.

  POST /detect   body: a JPEG      -> {"detections":[{"conf":0.41,"box":[cx,cy,w,h]}],"p":0.41,"ms":310}
                                      box values are fractions of the picture (0..1)
  GET  /health   -> {"ready":true,...}
"""
import hashlib
import io
import json
import os
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from PIL import Image

MODEL_URL = os.environ.get(
    "MODEL_URL",
    "https://github.com/TheSpaghettiDetective/obico-server/releases/download/"
    "ml-models-2026-11-23/model-weights-5a6b1be1fa.onnx",
)
MODEL_SHA256 = os.environ.get(
    "MODEL_SHA256", "0a6ebd8e30dbf6a450c50f9c0a5406f04ba7eb1c99fd5996e888c78bb383b9aa"
)
MODEL_DIR = os.environ.get("MODEL_DIR", "/models")
PORT = int(os.environ.get("PORT", "3333"))
THRESH = float(os.environ.get("THRESH", "0.08"))  # weaker boxes are ignored
MAX_BODY = 12 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 40_000_000

state = {"session": None, "error": "", "status": "starting"}
lock = threading.Lock()


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch_model():
    path = os.path.join(MODEL_DIR, "failure.onnx")
    if os.path.exists(path) and sha256(path) == MODEL_SHA256:
        return path
    os.makedirs(MODEL_DIR, exist_ok=True)
    state["status"] = "downloading the model (about 200 MB, first start only)"
    print(state["status"], flush=True)
    tmp = path + ".part"
    with urllib.request.urlopen(MODEL_URL, timeout=60) as r, open(tmp, "wb") as f:
        while True:
            block = r.read(1 << 20)
            if not block:
                break
            f.write(block)
    if sha256(tmp) != MODEL_SHA256:
        os.remove(tmp)
        raise RuntimeError("the downloaded model does not match its checksum")
    os.replace(tmp, path)
    return path


def load_forever():
    while state["session"] is None:
        try:
            path = fetch_model()
            state["status"] = "loading the model"
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = int(os.environ.get("THREADS", "0"))
            wanted = ["CUDAExecutionProvider", "CPUExecutionProvider"]
            have = ort.get_available_providers()
            state["session"] = ort.InferenceSession(path, opts, providers=[p for p in wanted if p in have])
            state["status"], state["error"] = "ready", ""
            print("ready, running on", state["session"].get_providers()[0], flush=True)
        except Exception as e:  # keep trying: the network may not be up yet
            state["error"] = str(e)
            print("model not ready:", e, flush=True)
            time.sleep(20)


def nms(boxes, scores, limit=0.45):
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        i, rest = order[0], order[1:]
        keep.append(i)
        x1 = np.maximum(boxes[i, 0], boxes[rest, 0])
        y1 = np.maximum(boxes[i, 1], boxes[rest, 1])
        x2 = np.minimum(boxes[i, 2], boxes[rest, 2])
        y2 = np.minimum(boxes[i, 3], boxes[rest, 3])
        inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
        area = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
        iou = inter / np.maximum(area[i] + area[rest] - inter, 1e-9)
        order = rest[iou <= limit]
    return keep


def detect(jpeg):
    session = state["session"]
    inp = session.get_inputs()[0]
    h, w = inp.shape[2], inp.shape[3]
    img = Image.open(io.BytesIO(jpeg)).convert("RGB").resize((w, h), Image.BILINEAR)
    x = np.asarray(img, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
    with lock:
        boxes, confs = session.run(None, {inp.name: x})[:2]
    boxes = np.asarray(boxes)[0].reshape(-1, 4)
    confs = np.asarray(confs)[0].max(axis=-1).reshape(-1)
    pick = confs > THRESH
    boxes, confs = np.clip(boxes[pick], 0, 1), confs[pick]
    out = []
    for i in nms(boxes, confs) if len(confs) else []:
        x1, y1, x2, y2 = (float(v) for v in boxes[i])
        out.append({"conf": round(float(confs[i]), 4),
                    "box": [round(v, 4) for v in ((x1 + x2) / 2, (y1 + y2) / 2, x2 - x1, y2 - y1)]})
    return out


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "not found"})
        s = state["session"]
        self.reply(200, {"ready": s is not None, "status": state["status"], "error": state["error"],
                         "device": s.get_providers()[0].replace("ExecutionProvider", "") if s else ""})

    def do_POST(self):
        if self.path != "/detect":
            return self.reply(404, {"error": "not found"})
        n = int(self.headers.get("content-length") or 0)
        if not 0 < n <= MAX_BODY:
            return self.reply(413, {"error": "send one JPEG, up to 12 MB"})
        data = self.rfile.read(n)
        if state["session"] is None:
            return self.reply(503, {"error": state["error"] or state["status"]})
        t = time.time()
        try:
            found = detect(data)
        except Exception as e:
            return self.reply(400, {"error": "could not read the picture: %s" % e})
        self.reply(200, {"detections": found, "p": round(sum(d["conf"] for d in found), 4),
                         "ms": int((time.time() - t) * 1000)})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    threading.Thread(target=load_forever, daemon=True).start()
    print("VoronCAM detector on port", PORT, flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
