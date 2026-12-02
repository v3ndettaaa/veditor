import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const HICOLOR_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const ihdrType = buf.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR') return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
    interlace: buf[28]
  };
}

export function decodePngRgba(buf) {
  const header = readPngHeader(buf);
  if (!header) {
    throw new Error('Invalid PNG file header');
  }
  if (header.bitDepth !== 8 || (header.colorType !== 6 && header.colorType !== 2) || header.interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${header.bitDepth}, colorType=${header.colorType}, interlace=${header.interlace})`
    );
  }

  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = header.colorType === 6 ? 4 : 3;
  const stride = header.width * bpp;
  const expectedLen = (stride + 1) * header.height;
  if (raw.length < expectedLen) {
    throw new Error(`Truncated PNG image data (${raw.length} < ${expectedLen})`);
  }

  const rgba = new Uint8Array(header.width * header.height * 4);
  let prevRow = new Uint8Array(stride);
  let curRow = new Uint8Array(stride);

  for (let y = 0; y < header.height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];

    for (let x = 0; x < stride; x++) {
      const filt = raw[rowStart + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = y > 0 ? prevRow[x] : 0;
      const c = x >= bpp && y > 0 ? prevRow[x - bpp] : 0;

      if (filter === 0) {
        curRow[x] = filt;
      } else if (filter === 1) {
        curRow[x] = (filt + a) & 0xff;
      } else if (filter === 2) {
        curRow[x] = (filt + b) & 0xff;
      } else if (filter === 3) {
        curRow[x] = (filt + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        curRow[x] = (filt + paethPredictor(a, b, c)) & 0xff;
      } else {
        throw new Error(`Unsupported PNG scanline filter type: ${filter}`);
      }
    }

    const dstRowOffset = y * header.width * 4;
    if (bpp === 4) {
      rgba.set(curRow, dstRowOffset);
    } else {
      for (let px = 0; px < header.width; px++) {
        rgba[dstRowOffset + px * 4] = curRow[px * 3];
        rgba[dstRowOffset + px * 4 + 1] = curRow[px * 3 + 1];
        rgba[dstRowOffset + px * 4 + 2] = curRow[px * 3 + 2];
        rgba[dstRowOffset + px * 4 + 3] = 255;
      }
    }

    const tmp = prevRow;
    prevRow = curRow;
    curRow = tmp;
  }

  return { width: header.width, height: header.height, data: rgba };
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function resizeRgbaArea(src, dstSize) {
  const { width: srcW, height: srcH, data } = src;
  const out = new Uint8Array(dstSize * dstSize * 4);

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = (dy * srcH) / dstSize;
    const sy1 = ((dy + 1) * srcH) / dstSize;
    const yStart = Math.max(0, Math.floor(sy0));
    const yEnd = Math.min(srcH - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = (dx * srcW) / dstSize;
      const sx1 = ((dx + 1) * srcW) / dstSize;
      const xStart = Math.max(0, Math.floor(sx0));
      const xEnd = Math.min(srcW - 1, Math.ceil(sx1) - 1);

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let sumW = 0;

      for (let sy = yStart; sy <= yEnd; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;

        for (let sx = xStart; sx <= xEnd; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;

          const w = wx * wy;
          const idx = (sy * srcW + sx) * 4;
          const alpha = data[idx + 3] / 255;
          sumR += data[idx] * alpha * w;
          sumG += data[idx + 1] * alpha * w;
          sumB += data[idx + 2] * alpha * w;
          sumA += alpha * w;
          sumW += w;
        }
      }

      const outIdx = (dy * dstSize + dx) * 4;
      const outA = sumW > 0 ? sumA / sumW : 0;
      if (sumA > 1e-6) {
        out[outIdx] = Math.min(255, Math.max(0, Math.round(sumR / sumA)));
        out[outIdx + 1] = Math.min(255, Math.max(0, Math.round(sumG / sumA)));
        out[outIdx + 2] = Math.min(255, Math.max(0, Math.round(sumB / sumA)));
      }
      out[outIdx + 3] = Math.min(255, Math.max(0, Math.round(outA * 255)));
    }
  }

  return out;
}

function hasExactRgbaPng(filePath, expectedSize) {
  if (!fs.existsSync(filePath)) return false;
  const header = readPngHeader(fs.readFileSync(filePath));
  return Boolean(
    header &&
      header.width === expectedSize &&
      header.height === expectedSize &&
      header.bitDepth === 8 &&
      header.colorType === 6
  );
}

/**
 * Ensures the full Freedesktop hicolor NxN.png icon set exists in `iconsDir`.
 * Uses tracked source icons from `src-tauri/icons` / `public/icons` when they
 * match the exact size and synthesizes any remaining sizes via area-average
 * downsampling of `src-tauri/icons/icon.png` so CI builds never depend on
 * committed artifacts under `electron/build/`.
 */
export function ensureLinuxHicolorIcons({ iconsDir, repoRoot }) {
  fs.mkdirSync(iconsDir, { recursive: true });

  const prebuiltBySize = {
    16: [path.join(repoRoot, 'public', 'icons', 'icon-16.png')],
    32: [
      path.join(repoRoot, 'src-tauri', 'icons', '32x32.png'),
      path.join(repoRoot, 'public', 'icons', 'icon-32.png')
    ],
    48: [path.join(repoRoot, 'public', 'icons', 'icon-48.png')],
    64: [path.join(repoRoot, 'src-tauri', 'icons', '64x64.png')],
    128: [
      path.join(repoRoot, 'src-tauri', 'icons', '128x128.png'),
      path.join(repoRoot, 'public', 'icons', 'icon-128.png')
    ],
    256: [path.join(repoRoot, 'src-tauri', 'icons', '128x128@2x.png')],
    512: [path.join(repoRoot, 'src-tauri', 'icons', 'icon.png')]
  };

  const masterCandidates = [
    path.join(repoRoot, 'src-tauri', 'icons', 'icon.png'),
    path.join(repoRoot, 'src-tauri', 'icons', '128x128@2x.png'),
    path.join(repoRoot, 'public', 'icons', 'icon-128.png')
  ];
  const masterPath = masterCandidates.find((candidate) => fs.existsSync(candidate));
  if (!masterPath) {
    throw new Error(`No source icon found. Checked: ${masterCandidates.join(', ')}`);
  }

  let decodedMaster = null;
  const getDecodedMaster = () => {
    if (!decodedMaster) {
      decodedMaster = decodePngRgba(fs.readFileSync(masterPath));
    }
    return decodedMaster;
  };

  for (const size of HICOLOR_SIZES) {
    const targetPath = path.join(iconsDir, `${size}x${size}.png`);
    if (hasExactRgbaPng(targetPath, size)) continue;

    const exactSource = (prebuiltBySize[size] || []).find((candidate) => hasExactRgbaPng(candidate, size));
    if (exactSource) {
      fs.copyFileSync(exactSource, targetPath);
      continue;
    }

    const resized = resizeRgbaArea(getDecodedMaster(), size);
    const pngBuf = encodePngRgba(size, size, resized);
    fs.writeFileSync(targetPath, pngBuf);
  }

  // Also mirror the 512x512 icon to build/icon.png so electron-builder / AppImage
  // .DirIcon and desktop managers always find a high-resolution root icon.
  const icon512 = path.join(iconsDir, '512x512.png');
  const rootIcon = path.join(path.dirname(iconsDir), 'icon.png');
  if (fs.existsSync(icon512) && !hasExactRgbaPng(rootIcon, 512)) {
    fs.copyFileSync(icon512, rootIcon);
  }

  return HICOLOR_SIZES.map((size) => path.join(iconsDir, `${size}x${size}.png`));
}
