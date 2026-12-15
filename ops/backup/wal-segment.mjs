export function nextWalSegment(seg) {
  if (!/^[0-9A-F]{24}$/i.test(seg)) throw new Error("invalid WAL segment");
  const upper = seg.toUpperCase();
  let tl = parseInt(upper.slice(0, 8), 16);
  let log = parseInt(upper.slice(8, 16), 16);
  let segno = parseInt(upper.slice(16, 24), 16);
  if (segno === 0xff) {
    segno = 0;
    log += 1;
  } else {
    segno += 1;
  }
  if (log > 0xffffffff) {
    log = 0;
    tl += 1;
  }
  return `${tl.toString(16).toUpperCase().padStart(8, "0")}${log.toString(16).toUpperCase().padStart(8, "0")}${segno.toString(16).toUpperCase().padStart(8, "0")}`;
}
if (process.argv[1] && process.argv[1].endsWith("wal-segment.mjs")) {
  process.stdout.write(nextWalSegment(process.argv[2] ?? ""));
}
