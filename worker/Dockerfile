# StoryReel worker: Node 22, ffmpeg with drawtext, a caption font, and Python for the Kokoro voice and the orchestral score.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core python3 python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && pip3 install --break-system-packages --no-cache-dir numpy pretty_midi kokoro-onnx soundfile \
 && pip3 install --break-system-packages --no-cache-dir --no-deps tinysoundfont
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY tools ./tools
ENV STORYREEL_WORK_DIR=/data
VOLUME /data
USER node
CMD ["node", "src/index.js"]
