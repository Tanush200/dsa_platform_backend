// Strips MongoDB operators ($gt, $ne, dotted paths) and null bytes from untrusted input, in place.
function sanitizeObjectInPlace(target) {
  if (!target || typeof target !== 'object') return target;
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      if (typeof target[i] === 'string') target[i] = target[i].replace(/\0/g, '');
      else sanitizeObjectInPlace(target[i]);
    }
    return target;
  }
  for (const key of Object.keys(target)) {
    if (key.startsWith('$') || key.includes('.') || key === '__proto__') {
      delete target[key];
      continue;
    }
    const val = target[key];
    if (typeof val === 'string') target[key] = val.replace(/\0/g, '');
    else if (val && typeof val === 'object') sanitizeObjectInPlace(val);
  }
  return target;
}

module.exports = { sanitizeObjectInPlace };
