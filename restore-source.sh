#!/usr/bin/env sh
set -eu
cat source-bundle/part-* > transport-tree-source.tar.gz
gzip -t transport-tree-source.tar.gz
tar -xzf transport-tree-source.tar.gz
printf '%s\n' "Исходники восстановлены в каталоге transport-tree-build/"
