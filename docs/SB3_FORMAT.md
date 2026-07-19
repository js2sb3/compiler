# Scratch 3 `project.json` 実装メモ

この文書は js2sb3 が出力時に守る保存形式をまとめたもの。

## archive

`.sb3` は ZIP で、ルートに `project.json` と costume/sound asset を置く。js2sb3 は白い Stage 背景を SVG asset として同梱する。

## project

```json
{
  "targets": [],
  "monitors": [],
  "extensions": [],
  "meta": {"semver": "3.0.0", "vm": "0.1.0-js2sb3", "agent": "js2sb3"}
}
```

Stage target は背景だけを持ち、コードは置かない。`main` sprite target にコンパイルした `variables`, `lists`, `blocks` と procedure をまとめる。Stage には背景と tempo/video/volume、`main` には sprite の位置・向き・表示・回転方式を含む正規の target property を持たせる。

## blocks

通常ブロック:

```json
{
  "opcode": "operator_add",
  "next": null,
  "parent": "親ID",
  "inputs": {},
  "fields": {},
  "shadow": false,
  "topLevel": false
}
```

top-level の hat/definition だけ `topLevel: true`, `x`, `y` を持つ。

input 配列の先頭:

- `1`: block と shadow が同じ（unobscured shadow）
- `2`: block のみ
- `3`: 実 block と、その下の shadow

compact primitive:

- `[4, value]`: number
- `[5, value]`: positive number
- `[6, value]`: whole number
- `[7, value]`: integer
- `[8, value]`: angle
- `[10, value]`: text
- `[12, name, variableId]`: variable reporter
- `[13, name, listId]`: list reporter

可変値を数値 socket に入れる場合は `[3, reporterId, [4, default]]` の形にし、固定値なら `[1, [4, value]]` とする。

## fields

選択式 field は Scratch の実際の選択文字列を保存する。

```json
{"OPERATOR": ["ceiling"]}
{"STOP_OPTION": ["this script"]}
{"VARIABLE": ["var_x", "variable-id"]}
{"LIST": ["__js_heap_values", "list-id"]}
```

`VARIABLE`, `LIST`, `BROADCAST_OPTION` は表示名だけでなく ID が必要。

## custom blocks

definition → prototype は `custom_block` input で接続する。prototype と call は同じ `proccode`, `argumentids`, `warp` mutation を持つ。prototype の引数 reporter は shadow block である。

boolean 引数は `%b`、それ以外は `%s` を使う。async/await を含まない通常関数は `warp: "true"`、含む関数は `"false"` にする。

## 配置

green flag script を左上に置き、procedure definition を一定の列幅と行間隔を持つグリッドに配置する。helper procedure はユーザー procedure の後ろにまとめる。ID と座標は入力に対して決定的にする。
