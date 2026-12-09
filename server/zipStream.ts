import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

const chunkSize = 65536;
export let __maxChunkBytes = 0;
function invalid(): never { throw new Error('INVALID_ARCHIVE'); }
export function checkDeadline(deadline:number) {
  if (Date.now() > deadline) throw new Error('ARCHIVE_PARSE_TIMEOUT');
}
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
let gb18030Decoder: TextDecoder | null | undefined;
let win1252Decoder: TextDecoder | undefined;
export function decodeEntryName(raw:Buffer, flags:number) {
  try { return utf8.decode(raw).normalize('NFC'); } catch { if (flags & 0x800) invalid(); }
  if (gb18030Decoder === undefined) {
    try { gb18030Decoder = new TextDecoder('gb18030', { fatal: true }); } catch { gb18030Decoder = null; }
  }
  if (gb18030Decoder) {
    try { return gb18030Decoder.decode(raw).normalize('NFC'); } catch {}
  }
  win1252Decoder ??= new TextDecoder('windows-1252');
  return win1252Decoder.decode(raw).normalize('NFC');
}
async function readAt(file:FileHandle, offset:number, length:number) {
  const buffer = Buffer.allocUnsafe(length);
  for (let read = 0; read < length;) {
    const {bytesRead} = await file.read(buffer, read, Math.min(chunkSize,length-read), offset+read);
    if (!bytesRead) invalid();
    __maxChunkBytes = Math.max(__maxChunkBytes, bytesRead);
    read += bytesRead;
  }
  return buffer;
}
function uint64(data:Buffer, offset:number) {
  if (offset + 8 > data.length) invalid();
  const number = Number(data.readBigUInt64LE(offset));
  if (!Number.isSafeInteger(number)) invalid();
  return number;
}
export interface ZipEntry {
  name:string; flags:number; method:number; crc:number; attr:number; size:number; compressed:number; local:number;
}
export async function directory(file:FileHandle, size:number, maxRaw:number, deadline:number) {
  const tail = await readAt(file,Math.max(0,size-66000),Math.min(size,66000));
  let end = tail.length-22;
  while (end >= 0 && (tail.readUInt32LE(end)!==0x06054b50 || end+22+tail.readUInt16LE(end+20)!==tail.length)) end--;
  if (end < 0 || tail.readUInt32LE(end+4)!==0 || tail.readUInt16LE(end+8)!==tail.readUInt16LE(end+10)) invalid();
  let count = tail.readUInt16LE(end+10), bytes = tail.readUInt32LE(end+12), offset = tail.readUInt32LE(end+16);
  let boundary = size-tail.length+end;
  if (count===0xffff || bytes===0xffffffff || offset===0xffffffff) {
    if (boundary<20) invalid();
    const locator = await readAt(file,boundary-20,20);
    if (locator.readUInt32LE(0)!==0x07064b50 || locator.readUInt32LE(4)!==0 || locator.readUInt32LE(16)!==1) invalid();
    const location = uint64(locator,8);
    if (location>boundary-76) invalid();
    const record = await readAt(file,location,56);
    if (record.readUInt32LE(0)!==0x06064b50 || record.readBigUInt64LE(16)!==0n || uint64(record,24)!==uint64(record,32) || uint64(record,4)!==boundary-32-location) invalid();
    count=uint64(record,32); bytes=uint64(record,40); offset=uint64(record,48); boundary=location;
  }
  if (count>maxRaw) throw new Error('TOO_MANY_FILES_IN_ARCHIVE');
  if (bytes>16*2**20) throw new Error('ARCHIVE_CENTRAL_DIRECTORY_TOO_LARGE');
  if (offset>boundary-bytes || count*46>bytes) invalid();
  const data = await readAt(file,offset,bytes), entries:ZipEntry[]=[];
  let cursor=0;
  for (let index=0;index<count;index++) {
    checkDeadline(deadline);
    if (cursor+46>bytes || data.readUInt32LE(cursor)!==0x02014b50 || data.readUInt16LE(cursor+34)!==0) invalid();
    const nameEnd=cursor+46+data.readUInt16LE(cursor+28), extraEnd=nameEnd+data.readUInt16LE(cursor+30), next=extraEnd+data.readUInt16LE(cursor+32);
    if (next>bytes) invalid();
    const flags=data.readUInt16LE(cursor+8);
    const entry={name:decodeEntryName(data.subarray(cursor+46,nameEnd),flags), flags, method:data.readUInt16LE(cursor+10), crc:data.readUInt32LE(cursor+16),
      attr:data.readUInt32LE(cursor+38), size:data.readUInt32LE(cursor+24), compressed:data.readUInt32LE(cursor+20), local:data.readUInt32LE(cursor+42)};
    const wide=(['size','compressed','local'] as const).filter(key=>entry[key]===0xffffffff);
    if (wide.length) {
      let found=false;
      for (let pos=nameEnd;pos+4<=extraEnd;) {
        const len=data.readUInt16LE(pos+2); if (pos+4+len>extraEnd) invalid();
        if (data.readUInt16LE(pos)===1) {
          if (len<wide.length*8) invalid();
          wide.forEach((key,index)=>{entry[key]=uint64(data,pos+4+index*8);}); found=true; break;
        }
        pos+=4+len;
      }
      if (!found) invalid();
    }
    entries.push(entry); cursor=next;
  }
  if (cursor!==bytes) invalid();
  return {entries,offset};
}
const crcTable=Uint32Array.from({length:256},(_,index)=>{
  let value=index;
  for(let bit=0;bit<8;bit++) value=(value>>>1)^((value&1)?0xedb88320:0);
  return value;
});
export async function sha256File(filePath:string, deadline:number) {
  const hash=createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath,{highWaterMark:chunkSize})) { checkDeadline(deadline); hash.update(chunk); }
  return hash.digest('hex');
}
export async function extractEntry(file:FileHandle, entry:ZipEntry, boundary:number, target:string, deadline:number) {
  if (entry.local>boundary-30) invalid();
  const header=await readAt(file,entry.local,30);
  if (header.readUInt32LE(0)!==0x04034b50 || header.readUInt16LE(6)&1 || header.readUInt16LE(8)!==entry.method) invalid();
  const start=entry.local+30+header.readUInt16LE(26)+header.readUInt16LE(28);
  if(start>boundary-entry.compressed || (entry.method===0 && entry.size!==entry.compressed)) invalid();
  async function* chunks() {
    for(let pos=0;pos<entry.compressed;pos+=chunkSize) {
      checkDeadline(deadline); yield await readAt(file,start+pos,Math.min(chunkSize,entry.compressed-pos));
    }
  }
  let written=0, crc=0xffffffff;
  const verify=new Transform({transform(chunk:Buffer,_encoding,callback){
    written+=chunk.length;
    if(Date.now()>deadline) return callback(new Error('ARCHIVE_PARSE_TIMEOUT'));
    if(written>entry.size) return callback(new Error('ARCHIVE_UNZIPPED_TOO_LARGE'));
    __maxChunkBytes=Math.max(__maxChunkBytes,chunk.length);
    for(const byte of chunk) crc=(crc>>>8)^crcTable[(crc^byte)&255];
    callback(null,chunk);
  }});
  try {
    await pipeline(Readable.from(chunks(),{objectMode:false}),entry.method===8?createInflateRaw():new PassThrough(),verify,fs.createWriteStream(target,{flags:'wx',mode:0o600}));
    if(written!==entry.size || ((~crc)>>>0)!==entry.crc) invalid();
  } catch(error) {
    await fs.promises.rm(target, { force: true }).catch(() => {});
    if(String((error as NodeJS.ErrnoException).code).startsWith('Z_')) invalid();
    throw error;
  }
}
