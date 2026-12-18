# Dev Postgres: the stock Alpine image plus pgvector, built from source at the
# version prod's CloudNativePG image ships (check with
# `select default_version from pg_available_extensions where name = 'vector'`).
# Staying on Alpine keeps the existing dev data volume's collation library.
# musl's float.h doesn't define FLT16_MAX (glibc's does), so pgvector's
# _Float16 path fails to compile on arm64 without mapping it to GCC's builtin.
FROM postgres:19.0-alpine3.23

ARG PGVECTOR_VERSION=1.0.0

RUN apk add --no-cache --virtual .build-deps git build-base clang llvm \
  && git clone --depth 1 --branch "v${PGVECTOR_VERSION}" https://github.com/pgvector/pgvector.git /tmp/pgvector \
  && make -C /tmp/pgvector OPTFLAGS="" PG_CPPFLAGS="-DFLT16_MAX=__FLT16_MAX__" \
  && make -C /tmp/pgvector install \
  && rm -rf /tmp/pgvector \
  && apk del .build-deps
