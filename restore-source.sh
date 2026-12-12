#!/usr/bin/env sh
set -eu

if [ ! -f transport-tree-build/package.json ]; then
  cat source-bundle/part-* > transport-tree-source.tar.gz
  gzip -t transport-tree-source.tar.gz
  tar -xzf transport-tree-source.tar.gz
fi

if [ ! -f transport-tree-build/package.json ]; then
  printf '%s\\n' "Не удалось восстановить исходный монорепозиторий: package.json не найден." >&2
  exit 1
fi

cp README.md transport-tree-build/README.md
cp DEVELOPMENT_LOG.md transport-tree-build/DEVELOPMENT_LOG.md
printf '%s\\n' "Исходники и документация доступны в каталоге transport-tree-build/"
