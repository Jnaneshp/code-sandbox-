FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    python3 \
    gcc \
    g++ \
    make \
    openjdk-17-jdk \
    golang \
    nodejs \
    npm \
    bash \
    curl \
    sqlite3 \
    coreutils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY sandbox-runner.sh /app/
RUN chmod +x /app/sandbox-runner.sh

ENTRYPOINT ["/app/sandbox-runner.sh"]
