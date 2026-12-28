import { gzipSync } from "node:zlib";

function record(name,type,value) {
  const bytes=Buffer.from(value);
  const header=Buffer.alloc(512);
  header.write(name);
  header.write(bytes.length.toString(8).padStart(11,"0"),124);
  header.fill(32,148,156);
  header.write(type,156);
  header.write("ustar\x0000",257);
  const sum=header.reduce((s,v)=>s+v,0);
  header.write(sum.toString(8).padStart(6,"0"),148);
  return Buffer.concat([header,bytes,Buffer.alloc((512-bytes.length%512)%512)]);
}
export function archive(entries,source) {
  return gzipSync(Buffer.concat([
    record("pax_global_header","g","52 comment="+source+"\n"),
    ...entries.map(([name,type="0",bytes="sample"])=>record("pcbc-website-"+source+"/"+name,type,bytes)),
    Buffer.alloc(1024),
  ]));
}
