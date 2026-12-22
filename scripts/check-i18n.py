#!/usr/bin/env python3
"""i18n gate for paseoTerm.

Fails (exit 1) on:
  - a Chinese t()/uiMessage()/data-label key missing from any locale
  - locale key-set drift vs en.ts
  - duplicate keys inside one locale file
  - {{placeholder}} mismatch between key and any translation
Warns (exit 0) on:
  - locale entries no source key references (may be data-driven; review)
  - bare Chinese JSX text nodes not wrapped in t() (review list, capped)

Usage: python3 scripts/check-i18n.py [--strict-unused]
"""
import glob
import re
import sys
from collections import Counter

LOCALES = ["en", "zh-tw", "ja", "ko", "fr", "de", "ru"]
ZH = re.compile(r"[\u4e00-\u9fff]")
ENTRY = re.compile(r'^\s*"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)"', re.M)

locale_entries, locale_keys = {}, {}
failed = False
for name in LOCALES:
    text = open(f"web/src/lib/locales/{name}.ts").read()
    pairs = ENTRY.findall(text)
    locale_entries[name] = dict(pairs)
    locale_keys[name] = set(locale_entries[name])
    dupes = [k for k, c in Counter(k for k, _ in pairs).items() if c > 1]
    if dupes:
        failed = True
        print(f"{name}.ts: {len(dupes)} duplicate keys: {dupes[:10]}")
en_keys = locale_keys["en"]

keys, bare = set(), []
for path in glob.glob("web/src/**/*.tsx", recursive=True) + glob.glob("web/src/**/*.ts", recursive=True):
    if "locales" in path or path.endswith("lib/i18n.ts"):
        continue
    source = open(path).read()
    keys.update(re.findall(r'\bt\(\s*"((?:[^"\\]|\\.)*)"', source))
    keys.update(re.findall(r"\bt\(\s*`([^`$]*)`", source))
    keys.update(re.findall(r'\buiMessage\(\s*"((?:[^"\\]|\\.)*)"', source))
    keys.update(re.findall(
        r'(?:label|description|title|placeholder|hint|name|text|message):\s*"((?:[^"\\]|\\.)*)"', source))
    if path.endswith(".tsx"):
        for m in re.finditer(r">\s*([^<>{}\n]*[\u4e00-\u9fff][^<>{}\n]*)\s*<", source):
            bare.append((path, m.group(1).strip()[:40]))

for name in LOCALES:
    missing = sorted(k for k in keys if k not in locale_keys[name] and ZH.search(k))
    drift = sorted(locale_keys[name] ^ en_keys)
    if missing or drift:
        failed = True
        print(f"{name}.ts: {len(missing)} missing, {len(drift)} drift vs en.ts")
        for key in (missing + drift)[:20]:
            print(" ", repr(key))

mismatch = []
for key in en_keys:
    want = set(re.findall(r"\{\{(\w+)\}\}", key))
    for name in LOCALES:
        got = set(re.findall(r"\{\{(\w+)\}\}", locale_entries[name].get(key, "")))
        if got != want:
            mismatch.append((name, key))
if mismatch:
    failed = True
    print(f"placeholder mismatches: {len(mismatch)}")
    for name, key in mismatch[:10]:
        print(f"  {name}.ts {key!r}")

unused = sorted(k for k in en_keys if k not in keys)
if unused:
    print(f"warn: {len(unused)} locale entries not referenced by a literal key "
          f"(data-driven labels may still use them)")
    if "--strict-unused" in sys.argv:
        failed = True
        for key in unused[:20]:
            print(" ", repr(key))
if bare:
    print(f"warn: {len(bare)} bare Chinese JSX text nodes (wrap in t()):")
    for path, text in bare[:15]:
        print(f"  {path}: {text}")

if failed:
    sys.exit(1)
print(f"i18n ok: {len(keys)} keys, {len(en_keys)} entries x {len(LOCALES)} locales")
