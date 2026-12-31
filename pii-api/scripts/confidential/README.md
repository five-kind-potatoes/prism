# 기밀 질문 모델 학습하기

직원의 질문이 회사 기밀인지 0~100점으로 매기는 모델입니다. `pii-api`의 `/confidential`이 이 모델을 씁니다. 두 가지 점수의 평균을 냅니다.

- **문장의 뜻을 보는 모델**: [multilingual-e5-small-ko-v2](https://huggingface.co/dragonkue/multilingual-e5-small-ko-v2)(Apache-2.0)를 우리 질문으로 다시 학습한 것
- **단어를 보는 방법**: 2~4글자 조각 가운데 기밀 질문에 자주 나오는 것을 배운 것

| 파일 | 하는 일 |
|---|---|
| `train.py` | 두 가지를 학습해 `pii-api`가 읽는 폴더로 저장 |
| `evaluate.py` | 질문 하나나 시험 파일의 점수를 계산. `pii-api`와 같은 코드를 씀 |

## 모델 받기

모델 파일은 저장소에 없습니다. **이 저장소는 공개이므로 모델 파일과 질문을 커밋하지 마세요.** 특히 `words.json`에는 학습 질문의 글자 조각이 들어 있습니다.

팀의 모델 버킷에서 받습니다. 버킷 이름과 접속 방법은 팀 안내서에 있습니다.

```bash
aws s3 cp s3://모델버킷/security-model/confidential/v1/ confidential-model/ --recursive --exclude weights.pt
cd confidential-model && sha256sum -c SHA256SUMS --ignore-missing
```

`.env`의 `CONFIDENTIAL_MODEL_DIR`에 이 폴더를 적으면 `pii-api`가 읽습니다. `weights.pt`는 문장 모델의 PyTorch 가중치(16비트)이고, 검사 서버에는 필요 없습니다.

## 점수 매겨 보기

```bash
cd pii-api/scripts/confidential
pip install -r requirements.txt
python evaluate.py 모델폴더 --text "발표 전인데 3분기 매출이 120억에서 80억으로 줄었어"
python evaluate.py 모델폴더 시험.csv
```

## 다시 학습하기

```bash
python train.py 학습.csv 새폴더
```

CSV에는 `question`과 `label`(`기밀` 또는 `일반`) 열이 있어야 합니다. 시험 파일에 `pair` 열을 더하면, 같은 짝의 두 질문을 모두 맞힌 비율도 나옵니다. GPU가 있으면 GPU를 씁니다.

새 모델은 시험 파일로 v1과 비교한 뒤, 버킷의 새 폴더(`v2`)에 올립니다. v1을 덮어쓰지 않습니다.

## v1의 점수

질문 1,000개(따로 만든 200개와 기밀·일반 짝 400쌍)로 학습하고, 학습에 쓰지 않은 질문 600개(기밀 300개, 일반 300개)로 시험했습니다. 모두 지어낸 질문이라 실제 직원의 질문에서는 점수가 다를 수 있습니다.

| 기준 | 정확도 | 놓친 기밀 | 기밀로 잘못 본 일반 | 짝을 둘 다 맞힘 |
|---|---|---|---|---|
| 50점 | 91.0% | 40개 | 14개 | 82.3% |
| 70점 (게이트웨이가 쓰는 기준) | 90.3% | 50개 | 8개 | 81.0% |

- 기밀 6개 중 1개는 놓치고, 일반 질문을 기밀로 잘못 볼 때도 있습니다. 그래서 게이트웨이는 막지 않고 기록만 합니다.
- v1은 이 코드로 정리하기 전의 스크립트로 학습했습니다. 정리한 `train.py`에 400쌍(800개)만 넣어 돌린 결과는 50점 기준 정확도 88.7%였고, 노트북 CPU에서 약 6분 걸렸습니다. 1,000개로는 다시 돌려 보지 않았습니다.
- 질문의 앞쪽 256토큰까지만 문장의 뜻을 봅니다.
- 8비트(INT8)로 줄이면 메모리가 약 330MB 줄지만, 일부 질문의 점수가 최대 37점 달라져 쓰지 않습니다.
