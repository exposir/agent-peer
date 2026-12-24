#!/usr/bin/env node
// [INPUT]: 依赖 node:zlib、node:fs/promises 与 macOS iconutil/sips 系统工具
// [OUTPUT]: 以纯代码光栅化生成高分辨率应用图标（icon.png/icon.icns）与状态栏模板图标（trayTemplate.png/@2x）
// [POS]: dashboard/scripts 的桌面视觉资产生成器，离线产出 dashboard/assets/ 下的全部图标文件
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "assets");
const ICON_PATH = path.join(ASSETS, "icon.png");
const ICONSET = path.join(ASSETS, "icon.iconset");

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data = Buffer.alloc(0)) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const start = y * width * 4;
    rows.push(Buffer.from([0]), rgba.subarray(start, start + width * 4));
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(Buffer.concat(rows), { level: 9 })),
    pngChunk("IEND"),
  ]);
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const centerX = Math.min(Math.max(x, left + radius), right - radius);
  const centerY = Math.min(Math.max(y, top + radius), bottom - radius);
  return (x - centerX) ** 2 + (y - centerY) ** 2 <= radius ** 2;
}

function distanceToSegment(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSquared = dx * dx + dy * dy;
  const projection = lengthSquared
    ? ((x - x1) * dx + (y - y1) * dy) / lengthSquared
    : 0;
  const t = Math.max(0, Math.min(1, projection));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

function mix(left, right, amount) {
  return left.map((value, index) =>
    Math.round(value + (right[index] - value) * amount),
  );
}

function appIconSample(x, y) {
  const outer = insideRoundedRect(x, y, 0.055, 0.055, 0.945, 0.945, 0.225);
  if (!outer) return [0, 0, 0, 0];
  const inner = insideRoundedRect(x, y, 0.063, 0.063, 0.937, 0.937, 0.217);
  let color = inner
    ? [
        ...mix([17, 19, 16], [31, 34, 28], Math.max(0, 0.55 - y * 0.35)),
        255,
      ]
    : [214, 92, 42, 255];

  const center = [0.5, 0.5];
  const nodes = [
    [0.25, 0.5],
    [0.71, 0.27],
    [0.71, 0.73],
  ];
  for (const point of nodes) {
    if (distanceToSegment(x, y, center[0], center[1], point[0], point[1]) <= 0.011) {
      color = [214, 92, 42, 255];
    }
  }
  for (const [nodeX, nodeY] of nodes) {
    if (Math.hypot(x - nodeX, y - nodeY) <= 0.064) {
      color = [238, 235, 218, 255];
    }
  }
  if (Math.hypot(x - center[0], y - center[1]) <= 0.085) {
    color = [214, 92, 42, 255];
  }
  return color;
}

function templateSample(x, y) {
  const center = [0.5, 0.5];
  const nodes = [
    [0.2, 0.5],
    [0.76, 0.24],
    [0.76, 0.76],
  ];
  let covered = false;
  for (const point of nodes) {
    if (distanceToSegment(x, y, center[0], center[1], point[0], point[1]) <= 0.048) {
      covered = true;
    }
  }
  for (const [nodeX, nodeY] of nodes) {
    if (Math.hypot(x - nodeX, y - nodeY) <= 0.11) covered = true;
  }
  if (Math.hypot(x - center[0], y - center[1]) <= 0.09) covered = true;
  return covered ? [0, 0, 0, 255] : [0, 0, 0, 0];
}

function render(sample, width, height, scale = 2) {
  const largeWidth = width * scale;
  const largeHeight = height * scale;
  const large = Buffer.alloc(largeWidth * largeHeight * 4);
  for (let y = 0; y < largeHeight; y += 1) {
    for (let x = 0; x < largeWidth; x += 1) {
      const pixel = sample((x + 0.5) / largeWidth, (y + 0.5) / largeHeight);
      const offset = (y * largeWidth + x) * 4;
      large[offset] = pixel[0];
      large[offset + 1] = pixel[1];
      large[offset + 2] = pixel[2];
      large[offset + 3] = pixel[3];
    }
  }

  const output = Buffer.alloc(width * height * 4);
  const samples = scale * scale;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sums = [0, 0, 0, 0];
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const offset = ((y * scale + sy) * largeWidth + (x * scale + sx)) * 4;
          for (let channel = 0; channel < 4; channel += 1) {
            sums[channel] += large[offset + channel];
          }
        }
      }
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        output[offset + channel] = Math.round(sums[channel] / samples);
      }
    }
  }
  return output;
}

async function writePng(target, width, height, sample, scale = 2) {
  await fs.writeFile(target, encodePng(width, height, render(sample, width, height, scale)));
}

async function main() {
  await fs.mkdir(ASSETS, { recursive: true });
  await writePng(ICON_PATH, 1024, 1024, appIconSample, 2);
  await writePng(
    path.join(ASSETS, "trayTemplate.png"),
    16,
    16,
    templateSample,
    6,
  );
  await writePng(
    path.join(ASSETS, "trayTemplate@2x.png"),
    32,
    32,
    templateSample,
    4,
  );

  await fs.rm(ICONSET, { recursive: true, force: true });
  await fs.mkdir(ICONSET);
  const variants = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
  ];
  for (const [name, size] of variants) {
    execFileSync("/usr/bin/sips", [
      "-z",
      String(size),
      String(size),
      ICON_PATH,
      "--out",
      path.join(ICONSET, name),
    ], { stdio: "ignore" });
  }
  await fs.copyFile(ICON_PATH, path.join(ICONSET, "icon_512x512@2x.png"));
  execFileSync("/usr/bin/iconutil", [
    "-c",
    "icns",
    ICONSET,
    "-o",
    path.join(ASSETS, "icon.icns"),
  ]);
  await fs.rm(ICONSET, { recursive: true, force: true });
  console.log("Generated assets/icon.icns, assets/icon.png and macOS tray templates.");
}

await main();
