/** A minimal DNS codec for the logging resolver: just what a forwarder with TTL 0 needs. */

export type Answer = { type: number; addr: string; ttlAt: number };
export type Parsed = { id: number; qname: string; qtype: number; qend: number; answers: Answer[] };

function readName(buf: Buffer, at: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = at;
  let next = -1;
  for (let hops = 0; hops < 64; hops++) {
    const len = buf[pos];
    if (len === undefined) throw new Error("dns: name runs past the packet");
    if (len === 0) {
      return { name: labels.join(".").toLowerCase(), next: next === -1 ? pos + 1 : next };
    }
    if ((len & 0xc0) === 0xc0) {
      if (next === -1) next = pos + 2;
      pos = ((len & 0x3f) << 8) | (buf[pos + 1] ?? 0);
      continue;
    }
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString("latin1"));
    pos += 1 + len;
  }
  throw new Error("dns: name has too many hops");
}

function ip6(b: Buffer): string {
  const parts: string[] = [];
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  return parts.join(":");
}

/** Parses a query or a response: the first question and every A or AAAA answer. */
export function parse(buf: Buffer): Parsed {
  const id = buf.readUInt16BE(0);
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  if (qd < 1) throw new Error("dns: no question");
  const q = readName(buf, 12);
  const qtype = buf.readUInt16BE(q.next);
  const qend = q.next + 4;
  let pos = qend;
  for (let i = 1; i < qd; i++) pos = readName(buf, pos).next + 4;
  const answers: Answer[] = [];
  for (let i = 0; i < an; i++) {
    const n = readName(buf, pos);
    const type = buf.readUInt16BE(n.next);
    const rdlen = buf.readUInt16BE(n.next + 8);
    const rd = n.next + 10;
    if (type === 1 && rdlen === 4) {
      answers.push({ type, addr: [...buf.subarray(rd, rd + 4)].join("."), ttlAt: n.next + 4 });
    } else if (type === 28 && rdlen === 16) {
      answers.push({ type, addr: ip6(buf.subarray(rd, rd + 16)), ttlAt: n.next + 4 });
    }
    pos = rd + rdlen;
  }
  return { id, qname: q.name, qtype, qend, answers };
}

/** Sets the TTL of every answer record of `buf` to 0, in place. Covers CNAMEs too. */
export function zeroTtls(buf: Buffer): Buffer {
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd; i++) pos = readName(buf, pos).next + 4;
  for (let i = 0; i < total; i++) {
    const n = readName(buf, pos);
    buf.writeUInt32BE(0, n.next + 4);
    pos = n.next + 10 + buf.readUInt16BE(n.next + 8);
  }
  return buf;
}

/** An answer to `query` for an A question: one A record, TTL 0. Other types get no answer. */
export function answerA(query: Buffer, addr: string | null): Buffer {
  const p = parse(query);
  const head = Buffer.from(query.subarray(0, p.qend));
  head.writeUInt16BE(0x8180, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(addr !== null && p.qtype === 1 ? 1 : 0, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(0, 10);
  if (addr === null || p.qtype !== 1) return head;
  const rr = Buffer.alloc(16);
  rr.writeUInt16BE(0xc00c, 0);
  rr.writeUInt16BE(1, 2);
  rr.writeUInt16BE(1, 4);
  rr.writeUInt32BE(0, 6);
  rr.writeUInt16BE(4, 10);
  const o = addr.split(".").map(Number);
  rr.set(o, 12);
  return Buffer.concat([head, rr]);
}
