function varint(n) {
  let v = BigInt(n)
  const out = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}
const pbVarint = (field, value) => Buffer.concat([varint((field << 3) | 0), varint(value)])
const pbBytes = (field, buf) => Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf])
const pbStr = (field, text) => pbBytes(field, Buffer.from(text, 'utf8'))

export function makeAntigravityDb(DatabaseSync, file, { cascadeId, responses }) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(cascadeId, cascadeId)
    const ins = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
    responses.forEach((r, idx) => {
      const mus = Buffer.concat([
        pbVarint(1, 1),
        pbVarint(2, r.input),
        pbVarint(3, r.output),
        pbVarint(5, r.cached ?? 0),
        pbStr(7, r.rid),
      ])
      const f1 = Buffer.concat([pbVarint(3, 1), pbBytes(4, mus)])
      ins.run(idx, pbBytes(1, f1))
    })
  } finally {
    db.close()
  }
}
