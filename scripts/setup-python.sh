#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PACKAGES=(
  pandas
  numpy
  scipy
  openpyxl
  xlrd
  python-docx
  python-pptx
  Pillow
  imagehash
  matplotlib
)

echo "[SciProof] Creating Python virtual environment in .venv..."
if ! uv venv .venv; then
  echo "[SciProof] Default uv venv failed, trying Python 3.12..."
  uv venv --python 3.12 .venv
fi

echo "[SciProof] Installing scientific audit dependencies..."
if ! uv pip install --python .venv/bin/python "${PACKAGES[@]}"; then
  echo "[SciProof] Install on default Python failed; retrying with Python 3.12..."
  rm -rf .venv
  uv venv --python 3.12 .venv
  uv pip install --python .venv/bin/python "${PACKAGES[@]}"
fi

echo "[SciProof] Verifying imports..."
.venv/bin/python -c "import pandas, numpy, scipy, openpyxl, xlrd, docx, pptx, PIL, imagehash, matplotlib; print('ALL_OK')"
