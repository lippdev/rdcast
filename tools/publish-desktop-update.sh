#!/usr/bin/env bash
# Empacota o RdCast.exe privado (com trailer RDHUB001 lido de infrastructure/docker/relay.env)
# e publica em /data/updates dentro do volume Docker do rdcast-relay para auto-update.
#
# Uso:
#   ./tools/publish-desktop-update.sh <caminho-para-RdCast.exe> [versão] [notas]

set -euo pipefail

RAW_EXE="${1:?Uso: $0 <caminho-para-RdCast.exe> [versão] [notas]}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$REPO_ROOT/infrastructure/docker/relay.env"
OUT_DIR="$REPO_ROOT/dist/windows"

if [ ! -f "$RAW_EXE" ]; then
  echo "Arquivo não encontrado: $RAW_EXE" >&2
  exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "relay.env não encontrado em $ENV_FILE" >&2
  exit 1
fi

VERSION="${2:-$(awk -F'"' '/^version =/{print $2; exit}' "$REPO_ROOT/Cargo.toml")}"
NOTES="${3:-Atualização RdCast $VERSION}"
HUB_KEY="$(awk -F= '/^RDCAST_HUB_KEY=/{print $2; exit}' "$ENV_FILE" | tr -d '[:space:]')"
if [ -z "$HUB_KEY" ]; then
  echo "RDCAST_HUB_KEY ausente em $ENV_FILE" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
SHORT_SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo local)"
PRIVATE_EXE="$OUT_DIR/RdCast-Privado-${VERSION}-${SHORT_SHA}.exe"

python3 - "$RAW_EXE" "$PRIVATE_EXE" "$HUB_KEY" "$REPO_ROOT/infrastructure/licenses/video-sdk.txt" "$REPO_ROOT/infrastructure/licenses/wry.txt" <<'PY'
import pathlib, struct, sys

src, dst, key = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3].encode('utf-8')
data = src.read_bytes()
if not data.startswith(b'MZ'):
    raise SystemExit('Erro: binário não começa com cabeçalho PE (MZ)')
# Evita duplicar trailer caso o arquivo já esteja provisionado.
if len(data) >= 12 and data[-8:] == b'RDHUB001':
    out = data
else:
    notices = pathlib.Path(sys.argv[4]).read_bytes() + b"\nWry\n" + pathlib.Path(sys.argv[5]).read_bytes()
    out = data + notices + key + struct.pack('<I', len(key)) + b'RDHUB001'
dst.write_bytes(out)
dst.chmod(0o600)
PY

cp -f "$PRIVATE_EXE" "$OUT_DIR/RdCast-Privado.exe"
chmod 600 "$OUT_DIR/RdCast-Privado.exe"

SHA256="$(sha256sum "$PRIVATE_EXE" | awk '{print $1}')"
SIZE="$(stat -c%s "$PRIVATE_EXE")"
MANIFEST_TMP="$(mktemp)"
trap 'rm -f "$MANIFEST_TMP"' EXIT

python3 - "$VERSION" "$SHA256" "$SIZE" "$NOTES" "$MANIFEST_TMP" <<'PY'
import json, pathlib, sys
version, sha, size, notes, out = sys.argv[1:]
pathlib.Path(out).write_text(json.dumps({
    "version": version,
    "sha256": sha,
    "size": int(size),
    "notes": notes,
    "downloadPath": "/api/hub/desktop/download",
}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

# Escreve no volume Docker `/data/updates` como o usuário do container (uid 10001, dono de `/data`),
# compatível com `read_only: true` e `cap_drop: [ALL]`.
docker exec rdcast-relay sh -c 'mkdir -p /data/updates'
docker exec -i rdcast-relay sh -c 'cat > /data/updates/RdCast.exe.tmp' < "$PRIVATE_EXE"
docker exec -i rdcast-relay sh -c 'cat > /data/updates/latest.json.tmp' < "$MANIFEST_TMP"
docker exec rdcast-relay sh -c 'mv /data/updates/RdCast.exe.tmp /data/updates/RdCast.exe && mv /data/updates/latest.json.tmp /data/updates/latest.json'

echo "Publicado auto-update no relay:"
echo "  Versão:  $VERSION"
echo "  Tamanho: $SIZE bytes"
echo "  SHA-256: $SHA256"
echo "  Privado: $PRIVATE_EXE"
