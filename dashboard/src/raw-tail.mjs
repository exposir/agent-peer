// [INPUT]: 依赖 node:fs/promises、node:path、node:zlib、./store-parsers.mjs 与 ./log-parser.mjs 的 IncrementalLogParser
// [OUTPUT]: 导出 rawTailMethods（_readLatestEventFast 增量尾事件解析、openRawView 含 .log.gz 解压、latestLogFile 与 readRawRange）
// [POS]: dashboard/src 的原始 Agent 日志流增量读取与随机区间切片层，支撑零 HTTP 卡片尾事件与实时日志 SSE
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const gunzipAsync = promisify(zlib.gunzip);

import { IncrementalLogParser, detectAgent } from "./log-parser.mjs";
import {
  LOG_RE,
  PeerStoreError,
  RAW_TAIL_CHARS,
  assertRawFileName,
  assertTopicName,
  readdirOrEmpty,
  sortLogNames,
} from "./store-parsers.mjs";

export const rawTailMethods = {
  async _readLatestEventFast(topic, file, logStat) {
    if (!logStat || logStat.size <= 0) return null;
    const cacheKey = `${topic}/${file}`;
    const cached = this._latestEventCache.get(cacheKey);
    const ino = logStat.ino || 0;

    if (cached && cached.ino === ino && cached.size === logStat.size) {
      return cached.event;
    }

    // Fast incremental append path: only read & parse newly appended bytes!
    if (
      cached &&
      cached.ino === ino &&
      logStat.size > cached.size &&
      logStat.size - cached.size <= 256 * 1024
    ) {
      try {
        const chunk = await this.readRawRange(
          topic,
          file,
          cached.size,
          logStat.size,
        );
        if (chunk.length > 0) {
          const parsed = cached.parser.push(chunk);
          let lastEv = parsed.events.at(-1) || null;
          if (!lastEv && cached.parser.remainder.length > 0) {
            const flush = new IncrementalLogParser({
              agent: cached.agent,
              file,
              offset: parsed.nextOffset,
              seqStart: cached.parser.nextSeq,
            }).push(Buffer.concat([cached.parser.remainder, Buffer.from("\n")]));
            lastEv = flush.events.at(-1) || null;
          }
          if (lastEv) cached.event = lastEv;
          cached.size = cached.size + chunk.length;
        }
        return cached.event;
      } catch {
        // Fall through to fresh tail parse
      }
    }

    // Cold tail scan: read last 32KB (expanding to 256KB once only if a giant line yielded 0 events)
    const filePath = this.rawFile(topic, file);
    const agent = detectAgent(file);
    for (const windowBytes of [32 * 1024, 256 * 1024]) {
      try {
        let buffer;
        let startOffset = 0;
        if (logStat.size > windowBytes) {
          const fh = await fs.open(filePath, "r");
          try {
            const tmp = Buffer.allocUnsafe(windowBytes);
            const { bytesRead } = await fh.read(
              tmp,
              0,
              windowBytes,
              logStat.size - windowBytes,
            );
            const slice = tmp.subarray(0, bytesRead);
            const firstNl = slice.indexOf(0x0a);
            buffer = firstNl >= 0 ? slice.subarray(firstNl + 1) : slice;
            startOffset = logStat.size - buffer.length;
          } finally {
            await fh.close();
          }
        } else {
          buffer = await fs.readFile(filePath);
        }
        const parser = new IncrementalLogParser({
          agent,
          file,
          offset: startOffset,
        });
        const parsed = parser.push(buffer);
        let events = parsed.events;
        if (parser.remainder.length > 0) {
          const flush = new IncrementalLogParser({
            agent,
            file,
            offset: parsed.nextOffset,
            seqStart: parser.nextSeq,
          }).push(Buffer.concat([parser.remainder, Buffer.from("\n")]));
          if (flush.events.length > 0) {
            events = [...events, ...flush.events];
          }
        }
        if (events.length === 0 && logStat.size > windowBytes && windowBytes < 256 * 1024) {
          continue;
        }
        const event = events.at(-1) || null;
        this._latestEventCache.set(cacheKey, {
          ino,
          size: logStat.size,
          agent,
          parser,
          event,
        });
        if (this._latestEventCache.size > 128) {
          const oldest = this._latestEventCache.keys().next().value;
          if (oldest) this._latestEventCache.delete(oldest);
        }
        return event;
      } catch {
        return null;
      }
    }
    return null;
  },


  async latestLogFile(topic) {
    const entries = await readdirOrEmpty(this.rawDir(topic));
    return sortLogNames(
      entries
        .filter((entry) => entry.isFile() && LOG_RE.test(entry.name))
        .map((entry) => entry.name),
    ).at(-1);
  },

  async openRawView(topic, file, options = {}) {
    assertTopicName(topic);
    assertRawFileName(file);
    const filePath = this.rawFile(topic, file);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        throw new PeerStoreError(`raw file not found: ${file}`, 404, "FILE_NOT_FOUND");
      }
      throw error;
    }
    if (!stat.isFile()) {
      throw new PeerStoreError(`raw file not found: ${file}`, 404, "FILE_NOT_FOUND");
    }

    const mode = options.mode === "raw" ? "raw" : "parsed";
    const limit = Math.max(0, Math.min(5000, Number(options.limit ?? 400) || 0));
    const agent = detectAgent(file);

    const isGzip = file.toLowerCase().endsWith(".gz");
    let decompressedFull = null;
    if (isGzip) {
      const rawGz = await fs.readFile(filePath);
      try {
        decompressedFull = await gunzipAsync(rawGz);
      } catch {
        decompressedFull = Buffer.alloc(0);
      }
    }
    const effectiveSize = decompressedFull ? decompressedFull.length : stat.size;

    // Small-tail fast path: for small `limit` queries (e.g. limit=1..10), read only
    // the trailing 64KB first instead of parsing 2MB of historical NDJSON!
    const windows =
      mode === "parsed" && limit > 0 && limit <= 10 && effectiveSize > 64 * 1024
        ? [64 * 1024, 2 * 1024 * 1024]
        : [2 * 1024 * 1024];

    let buffer;
    let slicedHead = false;
    let parser;
    let parsed;
    let flushedEvents = [];

    for (let wIdx = 0; wIdx < windows.length; wIdx += 1) {
      const maxWindow = windows[wIdx];
      slicedHead = false;
      if (decompressedFull) {
        if (decompressedFull.length > maxWindow) {
          const rawSlice = decompressedFull.subarray(decompressedFull.length - maxWindow);
          const firstNl = rawSlice.indexOf(0x0a);
          buffer = firstNl >= 0 ? rawSlice.subarray(firstNl + 1) : rawSlice;
          slicedHead = true;
        } else {
          buffer = decompressedFull;
        }
      } else if (stat.size > maxWindow) {
        const fh = await fs.open(filePath, "r");
        try {
          const tmp = Buffer.allocUnsafe(maxWindow);
          const { bytesRead } = await fh.read(tmp, 0, maxWindow, stat.size - maxWindow);
          const rawSlice = tmp.subarray(0, bytesRead);
          const firstNl = rawSlice.indexOf(0x0a);
          buffer = firstNl >= 0 ? rawSlice.subarray(firstNl + 1) : rawSlice;
          slicedHead = true;
        } finally {
          await fh.close();
        }
      } else {
        buffer = await fs.readFile(filePath);
      }

      parser = new IncrementalLogParser({
        agent,
        file,
        offset: effectiveSize - buffer.length,
      });
      parsed = parser.push(buffer);
      flushedEvents = parsed.events;
      if (parser.remainder.length > 0) {
        const tailFlush = new IncrementalLogParser({
          agent,
          file,
          offset: parsed.nextOffset,
          seqStart: parser.nextSeq,
        }).push(Buffer.concat([parser.remainder, Buffer.from("\n")]));
        if (tailFlush.events.length > 0) {
          flushedEvents = [...parsed.events, ...tailFlush.events];
        }
      }
      if (flushedEvents.length >= limit || wIdx === windows.length - 1) {
        break;
      }
    }

    const allEvents = mode === "parsed" ? flushedEvents : [];
    const events = limit === 0 ? [] : allEvents.slice(-limit);

    return {
      payload: {
        topic,
        file,
        offset: parsed.nextOffset,
        bytes: stat.size,
        truncated: slicedHead || allEvents.length > events.length,
        events,
        rawTail: buffer.toString("utf8").slice(-RAW_TAIL_CHARS),
      },
      parser,
      buffer,
      readOffset: stat.size,
      stat,
      path: filePath,
    };
  },

  async getRaw(topic, file, options = {}) {
    const view = await this.openRawView(topic, file, options);
    return view.payload;
  },

  async getRawStat(topic, file) {
    const filePath = this.rawFile(topic, file);
    try {
      return await fs.stat(filePath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  },

  async readRawRange(topic, file, start, end, maxBytes = 4 * 1024 * 1024) {
    const numericStart = Math.max(0, Number(start) || 0);
    let numericEnd = Number(end);
    if (!Number.isFinite(numericEnd)) numericEnd = numericStart;
    numericEnd = Math.min(numericEnd, numericStart + maxBytes);
    if (numericEnd <= numericStart) return Buffer.alloc(0);

    const filePath = this.rawFile(topic, file);
    const handle = await fs.open(filePath, "r");
    try {
      const length = Math.floor(numericEnd - numericStart);
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length - offset,
          numericStart + offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return offset === length ? buffer : buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  },
};
