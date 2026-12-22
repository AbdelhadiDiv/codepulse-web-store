// Minimal dependency-free router (Express-style) built on Node's http module.
'use strict';

class Router {
  constructor() {
    this.routes = []; // {method, pattern, keys, handler}
  }

  _add(method, path, handler) {
    const keys = [];
    const pattern = path
      .replace(/\/:([^/]+)/g, (_, key) => {
        keys.push(key);
        return '/([^/]+)';
      });
    this.routes.push({ method, regex: new RegExp('^' + pattern + '$'), keys, handler });
  }

  get(path, handler) { this._add('GET', path, handler); }
  post(path, handler) { this._add('POST', path, handler); }
  put(path, handler) { this._add('PUT', path, handler); }
  delete(path, handler) { this._add('DELETE', path, handler); }

  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.regex.exec(pathname);
      if (m) {
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        return { handler: r.handler, params };
      }
    }
    return null;
  }
}

module.exports = Router;
