#!/usr/bin/env python3
"""
Export `urchade/gliner_multi_pii-v1` to an INT8 ONNX model for 100% local offline execution
in Legal Privacy Shield v5 (`models/gliner_multi_pii_int8.onnx`).

Usage:
    pip install gliner torch onnx onnxruntime
    python scripts/export_models.py --output-dir models
"""

from __future__ import annotations

import argparse
from pathlib import Path

DEFAULT_MODEL_ID = "urchade/gliner_multi_pii-v1"


def export_gliner_int8(model_id: str, output_dir: Path, opset: int) -> Path:
    from gliner import GLiNER  # type: ignore[import-untyped]
    from onnxruntime.quantization import QuantType, quantize_dynamic  # type: ignore[import-untyped]

    output_dir.mkdir(parents=True, exist_ok=True)
    fp32_path = output_dir / "gliner_multi_pii_fp32.onnx"
    int8_path = output_dir / "gliner_multi_pii_int8.onnx"

    print(f"[1/3] Loading Hugging Face model: {model_id}")
    model = GLiNER.from_pretrained(model_id)

    print(f"[2/3] Exporting FP32 ONNX graph (opset {opset}) -> {fp32_path}")
    model.export_to_onnx(
        save_dir=str(output_dir),
        onnx_filename=fp32_path.name,
        quantize=False,
        opset=opset,
    )

    print(f"[3/3] Applying dynamic INT8 quantization -> {int8_path}")
    quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_path),
        weight_type=QuantType.QInt8,
    )

    tokenizer_json = output_dir / "tokenizer.json"
    if not tokenizer_json.exists() and hasattr(model, "data_processor"):
        tok = getattr(model.data_processor, "transformer_tokenizer", None)
        if tok is not None and hasattr(tok, "save_pretrained"):
            tok.save_pretrained(str(output_dir))

    if fp32_path.exists():
        fp32_path.unlink()

    print(f"Done! Local INT8 GLiNER model ready at: {int8_path}")
    if tokenizer_json.exists():
        print(f"Tokenizer ready at: {tokenizer_json}")
    return int8_path


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export urchade/gliner_multi_pii-v1 to INT8 ONNX for Legal Privacy Shield v5."
    )
    parser.add_argument(
        "--model-id",
        default=DEFAULT_MODEL_ID,
        help=f"Hugging Face model repository ID (default: {DEFAULT_MODEL_ID})",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("models"),
        help="Destination directory for exported ONNX model and tokenizer (default: models/)",
    )
    parser.add_argument(
        "--opset",
        type=int,
        default=17,
        help="ONNX opset version (default: 17)",
    )
    args = parser.parse_args()
    export_gliner_int8(args.model_id, args.output_dir, args.opset)


if __name__ == "__main__":
    main()
