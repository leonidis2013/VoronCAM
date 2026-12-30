# VoronCAM detector: spaghetti / failed print detection on the CPU
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 MODEL_DIR=/models PORT=3333
RUN pip install --no-cache-dir "onnxruntime>=1.20,<2" "numpy>=2,<3" "pillow>=11"
WORKDIR /app
COPY server.py ./
RUN useradd -u 1000 -m app && mkdir -p /models && chown app:app /models
USER app
VOLUME /models
EXPOSE 3333
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request as u;u.urlopen('http://127.0.0.1:3333/health',timeout=4)"
CMD ["python", "server.py"]
