FROM python:3.12-slim AS base
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py .
COPY router ./router
COPY pii ./pii

# docker compose run --rm --build inference-test 전용 (배포 이미지에는 테스트 도구를 넣지 않는다)
FROM base AS test
ENV PYTHONDONTWRITEBYTECODE=1
COPY requirements-dev.txt .
RUN pip install --no-cache-dir -r requirements-dev.txt
COPY tests ./tests
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider"]

# HuggingFace 모델을 ONNX로 1회 변환 (PyTorch는 최종 이미지에 포함하지 않는다)
FROM python:3.12-slim AS exporter
WORKDIR /export
RUN pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu \
    torch transformers tokenizers onnx onnxruntime
COPY scripts/export_onnx.py ./export_onnx.py
ARG ROUTER_MODEL_ID=dragonkue/multilingual-e5-small-ko-v2
RUN python export_onnx.py --model-id "${ROUTER_MODEL_ID}" --output-dir /model

# 최종 추론 전용 런타임 (onnxruntime + tokenizers + numpy + scikit-learn)
FROM base AS runtime
COPY --from=exporter /model /model
ENV ROUTER_MODEL_DIR=/model
ENV ROUTER_THREADS=4
EXPOSE 8000
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
