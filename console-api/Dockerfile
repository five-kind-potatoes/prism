FROM python:3.13-slim AS base
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

# 테스트할 때만 쓰는 이미지. 배포하는 이미지에는 테스트 도구를 넣지 않는다
FROM base AS test
ENV PYTHONDONTWRITEBYTECODE=1
COPY requirements-dev.txt .
RUN pip install --no-cache-dir -r requirements-dev.txt
COPY tests ./tests
CMD ["sh", "-c", "ruff check . && ruff format --check . && python -m pytest -q -p no:cacheprovider"]

FROM base
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
