#!/usr/bin/env sh
set -eu
cat source-bundle/part-* > transport-tree-source.tar.gz
gzip -t transport-tree-source.tar.gz
tar -xzf transport-tree-source.tar.gz
cp README.md transport-tree-build/README.md
cp DEVELOPMENT_LOG.md transport-tree-build/DEVELOPMENT_LOG.md
printf '%s\n' "Исходники и документация восстановлены в каталоге transport-tree-build/"
