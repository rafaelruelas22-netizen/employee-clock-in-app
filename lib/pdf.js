'use strict';
// Minimal valid PDF writer using only Node built-ins.
// Core fonts (Helvetica / Courier) need no embedding. JPEG photos are
// embedded as DCTDecode image XObjects, one per page. Text content
// streams are left uncompressed so the output stays inspectable.

function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    i += 2 + len;
  }
  return null;
}

function escText(s) {
  return String(s ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

// lines: [{text, font: 'F1'|'F2', size}] — paginated automatically.
// images: [{buf, caption}] — appended after the text pages (JPEG only).
function buildPdf(lines, images = []) {
  const PAGE_W = 612, PAGE_H = 792, MARGIN = 48, TOP = PAGE_H - MARGIN, BOTTOM = MARGIN;

  // --- paginate text ---
  const textPages = [];
  let cur = [], y = TOP;
  for (const line of lines) {
    const lh = Math.round(line.size * 1.45);
    if (y - lh < BOTTOM && cur.length) { textPages.push(cur); cur = []; y = TOP; }
    cur.push(line); y -= lh;
  }
  if (cur.length || !textPages.length) textPages.push(cur);

  const pageContents = textPages.map((pageLines) => {
    let s = `BT ${MARGIN} ${TOP} Td `;
    for (const line of pageLines) {
      s += `/${line.font} ${line.size} Tf ${Math.round(line.size * 1.45)} TL (${escText(line.text)}) Tj T* `;
    }
    s += 'ET';
    return { content: Buffer.from(s, 'latin1'), image: null };
  });
  for (const img of images) {
    const size = jpegSize(img.buf);
    if (!size) continue; // PNG or unreadable — cannot embed in this minimal writer
    pageContents.push({ content: null, image: { buf: img.buf, ...size, caption: img.caption || 'Photo' } });
  }

  // --- assign object numbers ---
  // 1 catalog, 2 pages, 3 Helvetica, 4 Courier, then per page: page obj,
  // content obj, and (for image pages) the image XObject.
  let next = 5;
  const pageObjs = [];
  for (const pc of pageContents) {
    pc.pageNum = next++;
    pc.contentNum = next++;
    if (pc.image) pc.image.imageNum = next++;
    pageObjs.push(pc.pageNum);
  }

  const objects = new Map(); // num -> Buffer
  objects.set(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'));
  objects.set(2, Buffer.from(`<< /Type /Pages /Kids [${pageObjs.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjs.length} >>`));
  objects.set(3, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  objects.set(4, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'));

  for (const pc of pageContents) {
    if (pc.image) {
      const { buf, width, height, caption, imageNum } = pc.image;
      const boxW = PAGE_W - MARGIN * 2, boxH = PAGE_H - MARGIN * 2 - 30;
      const scale = Math.min(boxW / width, boxH / height);
      const dw = Math.round(width * scale), dh = Math.round(height * scale);
      const x = Math.round(MARGIN + (boxW - dw) / 2), yy = Math.round(BOTTOM + (boxH - dh) / 2);
      const content = `BT ${MARGIN} ${TOP} Td /F1 11 Tf (${escText(caption)}) Tj ET\nq ${dw} 0 0 ${dh} ${x} ${yy} cm /Im0 Do Q`;
      pc.contentBuf = Buffer.from(content, 'latin1');
      const dict = `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${buf.length} >>`;
      objects.set(imageNum, Buffer.concat([Buffer.from(dict + '\nstream\n', 'latin1'), buf, Buffer.from('\nendstream', 'latin1')]));
      objects.set(pc.pageNum, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Im0 ${imageNum} 0 R >> >> /Contents ${pc.contentNum} 0 R >>`));
    } else {
      pc.contentBuf = pc.content;
      objects.set(pc.pageNum, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pc.contentNum} 0 R >>`));
    }
    objects.set(pc.contentNum, Buffer.concat([
      Buffer.from(`<< /Length ${pc.contentBuf.length} >>\nstream\n`, 'latin1'),
      pc.contentBuf,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  }

  // --- assemble with xref ---
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = parts[0].length;
  const offsets = new Map();
  const nums = [...objects.keys()].sort((a, b) => a - b);
  for (const n of nums) {
    offsets.set(n, pos);
    const head = Buffer.from(`${n} 0 obj\n`, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    parts.push(head, objects.get(n), tail);
    pos += head.length + objects.get(n).length + tail.length;
  }
  const xrefPos = pos;
  let xref = `xref\n0 ${nums.length + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= nums.length; n++) xref += `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${nums.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

module.exports = { buildPdf, jpegSize };
