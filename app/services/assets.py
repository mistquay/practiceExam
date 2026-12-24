"""零构建链前端资源版本化：按 static/ 全部文件内容计算 BUILD_ID。

原生 ESM 模块通过 `/static/v/{BUILD_ID}/app.js` 入口加载后，所有相对 import
（./views/...、../state/...）会自动继承同一版本前缀：
  * 后端任意前端文件更新重启后 BUILD_ID 立即变化，浏览器、Cloudflare、又拍云均访问全新 URL，
    从根源杜绝新旧模块混用（如 export 缺失报错或旧页面残留）。
  * 带版本前缀的静态资源可安全设置 1 年 immutable 强缓存，CDN 边缘命中更快。
"""
from __future__ import annotations

import hashlib
import mimetypes
import posixpath
import re
from pathlib import Path

from app.config import STATIC_DIR

NO_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
    "CDN-Cache-Control": "no-store",
    "Cloudflare-CDN-Cache-Control": "no-store",
    "Surrogate-Control": "no-store",
}

IMMUTABLE_HEADERS = {
    "Cache-Control": "public, max-age=31536000, immutable",
}

# 确保 Windows 注册表缺失 .js / .woff2 映射时仍返回标准 MIME 类型
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("font/woff2", ".woff2")


def compute_build_id(static_dir: Path = STATIC_DIR) -> str:
    digest = hashlib.sha256()
    for path in sorted(p for p in static_dir.rglob("*") if p.is_file()):
        rel = path.relative_to(static_dir).as_posix()
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:12]


_STATIC_IMPORT = re.compile(r'^import\s[^;]*?from\s+["\'](\.{1,2}/[^"\']+)["\']', re.M)


def entry_modules(static_dir: Path = STATIC_DIR, entry: str = "app.js") -> list[str]:
    """入口 app.js 的全部静态 import（递归，不含动态 import()），相对 static/ 的路径，按发现顺序。"""
    seen, queue = [], [entry]
    while queue:
        rel = queue.pop(0)
        if rel in seen:
            continue
        seen.append(rel)
        text = (static_dir / rel).read_text(encoding="utf-8")
        base = posixpath.dirname(rel)
        queue += [posixpath.normpath(posixpath.join(base, m)) for m in _STATIC_IMPORT.findall(text)]
    return seen[1:]


def render_index_html(build_id: str, static_dir: Path = STATIC_DIR) -> bytes:
    raw = (static_dir / "index.html").read_text(encoding="utf-8")
    prefix = f"/static/v/{build_id}/"
    html = raw.replace('"/static/', f'"{prefix}').replace("'/static/", f"'{prefix}")
    # 原生 ESM 逐层 import 要多次往返；首屏就要的模块一次性预加载，把请求链压平（冷加载、发版后更明显）
    preload = "".join(f'<link rel="modulepreload" href="{prefix}{m}" />\n    ' for m in entry_modules(static_dir))
    boot_script = f'{preload}<script>window.__APP_BUILD__="{build_id}";</script>\n  </head>'
    if "</head>" in html:
        html = html.replace("</head>", boot_script, 1)
    return html.encode("utf-8")


def resolve_static_file(rel_path: str, static_dir: Path = STATIC_DIR) -> Path | None:
    if not rel_path or rel_path.startswith("/") or "\\" in rel_path:
        return None
    root = static_dir.resolve()
    try:
        target = (root / rel_path).resolve()
    except (OSError, ValueError):
        return None
    if target == root or root not in target.parents or not target.is_file():
        return None
    return target


BUILD_ID = compute_build_id()
INDEX_HTML_BYTES = render_index_html(BUILD_ID)
