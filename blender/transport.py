# SPDX-License-Identifier: GPL-3.0-or-later
import json


def read_json(path):
    with path.open(encoding="utf-8-sig") as file:
        return json.load(file)


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value), encoding="utf-8")
    temporary.replace(path)
