'use strict';

const { isIP, SocketAddress } = require('node:net');

// Internal health checks without an edge header must not consume the external sample.
const nextSampleAt = { withEdge: 0, withoutEdge: 0 };

function _canonicalIp(value) {
  if (typeof value !== 'string') return null;
  const version = isIP(value);
  if (!version || value.includes('%')) return null;
  const address = version === 4 ? `::ffff:${value}` : value;
  return new SocketAddress({ family: 'ipv6', address }).address;
}

function _compareProxyHops(req, edgeHeader) {
  const indeterminate = { edgeHop: 'indeterminate', expressMatches: null };
  const visitor = _canonicalIp(edgeHeader);
  const forwarded = req.get('X-Forwarded-For');
  if (!visitor || (forwarded !== undefined && (typeof forwarded !== 'string' || forwarded.length > 1024))) {
    return indeterminate;
  }
  const hops = forwarded === undefined ? [] : forwarded.split(',').reverse().map((hop) => hop.trim());
  const chain = [req.socket.remoteAddress, ...hops].map(_canonicalIp);
  if (chain.includes(null)) return indeterminate;
  const selected = _canonicalIp(req.ip);
  if (!selected) return indeterminate;

  const first = chain.indexOf(visitor);
  const expressMatches = selected === visitor;
  if (first === -1) return { edgeHop: 'no-match', expressMatches };
  return { edgeHop: first === chain.lastIndexOf(visitor) ? first : 'ambiguous', expressMatches };
}

function observeHealthProxy(req) {
  const edgeHeader = req.get('CF-Connecting-IP');
  const bucket = edgeHeader === undefined ? 'withoutEdge' : 'withEdge';
  const now = Date.now();
  if (now < nextSampleAt[bucket]) return;
  nextSampleAt[bucket] = now + 60_000;
  console.info('[health-proxy]', _compareProxyHops(req, edgeHeader));
}

module.exports = { observeHealthProxy };
