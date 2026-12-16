// What a file to send really is (server/utils/file-sniff.ts): an allowlist
// decided from the bytes, never from the name or content-type.
//
//   pnpm test:send-file
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it has
// no imports, for this reason.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sendFileName, sniffFile } from '../server/utils/file-sniff.ts'

/** A ZIP with stored (uncompressed) entries and a real central directory. */
function zip(names) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const name of names) {
    const nameBytes = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(nameBytes.length, 26)
    locals.push(local, nameBytes)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014B50, 0)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50, 0)
  eocd.writeUInt16LE(names.length, 8)
  eocd.writeUInt16LE(names.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

test('JPEG and PNG are photos', () => {
  assert.equal(sniffFile(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0])).extension, 'jpg')
  assert.equal(sniffFile(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0])).kind, 'photo')
})

test('PDF is a document', () => {
  assert.deepEqual(sniffFile(Buffer.from('%PDF-1.7\n...')), { kind: 'document', mimeType: 'application/pdf', extension: 'pdf' })
})

test('OOXML by its part folder; macros and bare ZIPs refused', () => {
  assert.equal(sniffFile(zip(['[Content_Types].xml', '_rels/.rels', 'word/document.xml'])).extension, 'docx')
  assert.equal(sniffFile(zip(['[Content_Types].xml', 'xl/workbook.xml'])).extension, 'xlsx')
  assert.equal(sniffFile(zip(['[Content_Types].xml', 'ppt/presentation.xml'])).extension, 'pptx')
  assert.match(sniffFile(zip(['[Content_Types].xml', 'word/document.xml', 'word/vbaProject.bin'])).refused, /macros/)
  assert.match(sniffFile(zip(['payload.exe'])).refused, /ZIP archive/)
  assert.match(sniffFile(Buffer.from([0x50, 0x4B, 0x03, 0x04, 1, 2, 3])).refused, /damaged/)
})

test('UTF-8 text; the name only picks csv/md/txt', () => {
  assert.equal(sniffFile(Buffer.from('a,b\n1,2\n'), 'report.csv').extension, 'csv')
  assert.equal(sniffFile(Buffer.from('# Title\n'), 'notes.md').extension, 'md')
  assert.equal(sniffFile(Buffer.from('hello'), 'x.exe').extension, 'txt')
  assert.equal(sniffFile(Buffer.from('héllo ✓')).extension, 'txt')
})

test('binary, NUL, invalid UTF-8, HTML, programs and old Office refused', () => {
  assert.ok('refused' in sniffFile(Buffer.from([0x61, 0x00, 0x62])))
  assert.ok('refused' in sniffFile(Buffer.from([0xC3, 0x28])))
  assert.match(sniffFile(Buffer.from('<!DOCTYPE html><html>')).refused, /HTML/)
  assert.match(sniffFile(Buffer.from('<svg xmlns=...>')).refused, /SVG/)
  assert.match(sniffFile(Buffer.from('MZ\x90\x00')).refused, /program/)
  assert.match(sniffFile(Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1])).refused, /old-format/)
  assert.match(sniffFile(Buffer.from('GIF89a')).refused, /GIF/)
  assert.match(sniffFile(Buffer.alloc(0)).refused, /empty/)
})

test('file names: cleaned, extension forced to the type found', () => {
  assert.equal(sendFileName('invoice.pdf.exe', 'pdf'), 'invoice.pdf')
  assert.equal(sendFileName('../../etc/passwd', 'txt'), 'etc passwd.txt')
  assert.equal(sendFileName('Q3 report', 'xlsx'), 'Q3 report.xlsx')
  assert.equal(sendFileName(undefined, 'pdf'), 'file.pdf')
  assert.equal(sendFileName('a\u0000b‮c', 'pdf').includes('\u0000'), false)
  assert.equal([...sendFileName('x'.repeat(500), 'pdf')].length, 104)
})
