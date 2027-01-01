"""dragonkue/multilingual-e5-small-ko-v2 모델을 ONNX(FP32)로 변환하고 8비트로 줄여 저장한다.

Docker 빌드 단계(exporter)나 로컬 개발 시 한 번 실행하면,
런타임 컨테이너에서는 PyTorch 없이 onnxruntime + tokenizers만으로 추론할 수 있다.
"""

import argparse
from pathlib import Path

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import AutoModel, AutoTokenizer

DEFAULT_MODEL_ID = "dragonkue/multilingual-e5-small-ko-v2"


class EncoderWrapper(torch.nn.Module):
    def __init__(self, base_model):
        super().__init__()
        self.base = base_model

    def forward(self, input_ids, attention_mask):
        return self.base(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state


def export_model(model_id: str, output_dir: Path) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    onnx_path = output_dir / "model.onnx"
    full_path = output_dir / "model_fp32.onnx"

    tokenizer = AutoTokenizer.from_pretrained(model_id)
    model = AutoModel.from_pretrained(model_id)
    model.eval()

    tokenizer.save_pretrained(output_dir)

    sample = tokenizer(
        ["query: 연차 사용 기준 알려줘"],
        padding=True,
        truncation=True,
        max_length=32,
        return_tensors="pt",
    )

    wrapper = EncoderWrapper(model)
    torch.onnx.export(
        wrapper,
        (sample["input_ids"], sample["attention_mask"]),
        str(full_path),
        input_names=["input_ids", "attention_mask"],
        output_names=["last_hidden_state"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "last_hidden_state": {0: "batch", 1: "seq"},
        },
        opset_version=14,
        do_constant_folding=True,
        dynamo=False,
    )
    # 메모리 2GB 서버에서 쓰려고 8비트로 줄인다. 메모리는 평소 870MB에서 540MB로 줄고, 판단은 300건 중 289건이 같았다
    quantize_dynamic(
        str(full_path), str(onnx_path), weight_type=QuantType.QInt8, per_channel=True, reduce_range=True
    )
    full_path.unlink()
    print(f"Exported ONNX model to {onnx_path}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-id", default=DEFAULT_MODEL_ID)
    parser.add_argument("--output-dir", default="/model")
    args = parser.parse_args()
    export_model(args.model_id, Path(args.output_dir))


if __name__ == "__main__":
    main()
