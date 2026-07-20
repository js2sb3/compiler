# js2sb3 実装計画

## 目的

JavaScript を Scratch 3 のプロジェクト (`.sb3`) に変換する。単に実行可能にするだけでなく、Scratch エディターで開いたときに次を満たすことを品質目標にする。

- 正しい入力 shadow、フィールド、選択値、procedure mutation を出力する。
- ソース上の関数・クラス・ループが、まとまりのあるカスタムブロックとして見える。
- 生成ブロック ID と配置が決定的で、同じ入力から同じ `project.json` を作る。
- IR で変数を一元管理し、同名・同用途の重複変数と明らかな冗長代入を除去する。
- 実装不能な構文を黙って誤変換せず、ソース位置つき診断を返す。

## コンパイルパイプライン

1. Acorn で JavaScript を ESTree AST にする。
2. ローカル `import` を再帰的に読み込み、`export` と binding を結ぶ。
3. 宣言を先に収集し、スコープとクラス継承表を作る。
4. AST を Scratch ネイティブ opcode を持つ IR に lowering する。
   - 式内の関数呼び出しは prelude と reporter に分解する。
   - `return`、`break`、`continue` は専用 procedure と `stop this script` に変換する。
   - class/object は heap helper と class/method procedure に変換する。
5. IR optimizer が変数表を正規化し、未使用内部変数と連続する冗長代入を除去する。
6. IR emitter が Scratch 3 の block graph、コードを持たない Stage、コードを持つ `main` sprite、各 SVG asset を作る。
7. deterministic ZIP として `.sb3` を出力する。
8. validator と構造テストで parent/next/input/procedure/field の整合性を確認する。

## IR

IR は人間向け Scratch 文の文字列ではなく、ID 付きの構造化データである。

```json
{
  "format": "js2sb3-ir",
  "version": 1,
  "variables": [{"id": "var_…", "name": "var_x"}],
  "scripts": [{
    "id": "script_…",
    "kind": "event",
    "hat": {"op": "event_whenflagclicked"},
    "body": [{
      "id": "stmt_…",
      "op": "data_setvariableto",
      "inputs": {
        "VALUE": {
          "id": "expr_…",
          "op": "operator_add",
          "inputs": {"NUM1": {"op": "literal", "value": 1}, "NUM2": {"op": "literal", "value": 2}}
        }
      }
    }]
  }]
}
```

IR の `op` は原則 Scratch opcode と一致する。procedure や object helper のようにエミッタで展開が必要なものだけ `js_*` 仮想 opcode を使用する。

## JavaScript lowering 方針

### 変数

- `var x` → `var_x`
- `const x` → `const_x`
- `let x` → `<scope>_x`
- 関数引数 → Scratch procedure argument reporter
- `return` → `<FunctionName>_ret` への代入後、`stop this script`

名前が衝突した場合だけ、読みやすいスコープ名または短い連番を追加する。変数 ID は名前とは別の決定的 ID とする。

### 演算

Scratch の演算 reporter を木として組み合わせる。`<=` は `not (>)`、`>=` は `not (<)`。三角関数の入力は radians → degrees、逆三角関数の出力は degrees → radians に変換する。

Scratch に直接ない `Math.*` は展開式または生成 helper procedure にする。32-bit/float16/float32/precise sum のように複数手順が必要なものは procedure とする。

### 制御

- `while (x)` → `repeat until not x`
- `for` → 初期化 + `repeat until not condition` + update
- `switch` → `if / else if / else`
- `break` / `continue` を持つループ → 反復本体専用 procedure
- `try/catch` → error 状態変数を持つ専用 procedure
- `async/await` を持つ関数 → warp を無効化して通常の Scratch scheduler に譲る

### object / class

Scratch には object がないため、instance ID と 3 本の平行 list (`object`, `key`, `value`) を heap として使う。

- property 集合を静的に確定できる object literal、factory 関数の戻り値、class instance は固定 shape として解析する。
- 固定 shape の property 名はコンパイル時に slot 番号へ変換し、専用の value list を `object base + slot` だけで直接参照する。
- factory の戻り値と関数引数を通る固定 shape／array は呼び出し関係と利用方法から伝播させる。
- 継承 class は親の slot 配置を先頭に引き継ぐため、親 constructor/method も子 instance の同じ index を直接操作できる。
- 固定 shape 上の computed property は、その shape の property だけを照合して slot を選ぶ。
- property 集合を保証できない object、列挙、`with` などは従来の 3 list heap にフォールバックする。
- 固定 shape の `new C()` は value list 上の base を確保し、それ以外は ID と class 名を動的 heap に保存して constructor procedure を呼ぶ。
- method は `C::method(this, ...)` procedure にする。
- 固定 shape の property get/set/delete は直接 list index に変換し、動的 shape だけ heap helper procedure にする。
- `extends` は class-parent table に保存する。
- `instanceof` と `super` は class-parent tableを参照する。
- 動的 method 呼び出しは method 名ごとの dispatcher procedure にする。

この方式は JSON 文字列に object 全体を詰める方式より、生成 Scratch ブロックが読め、property 操作も Scratch の list block として追跡できる。

JavaScript の array は object の property heap から分離し、`base`、`length`、`capacity` と連続 value 領域で表現する。既知の array access は `base + JavaScript index` の Scratch list index に直接変換し、書き込み時は必要な場合だけ capacity を倍増して領域を移す。関数引数など型が確定しない経路でも、array ID の flag を一度確認した後は同じ O(1) の array helper を使い、property key list は走査しない。

JavaScript の array index は 0 始まり、Scratch list は 1 始まりなので、各 array の `base` 自体を Scratch list 上の先頭位置として保持する。文字列の `text[index]` と `charAt(index)` は Scratch の `letter (index + 1) of text` に変換する。

Canvas 2D プロジェクトでは、Scratchの1リスト200,000要素上限を超えるフレームバッファや作業配列に対応するため、array value と metadata をページ化した複数リストへ格納する。

## 対応範囲と段階

### v0.1（この実装）

- 宣言、代入、算術・論理・比較、32-bit bitwise、条件、主要ループ、switch fall-through
- function/call/return、break/continue wrapper
- Math 定数と指定 Math API
- class/new/extends/super/instanceof/property/delete
- ローカル import/export
- try/catch/throw、通常完了時の finally、void、with
- optional chaining、nullish/logical assignment
- `Array.prototype.push`
- async function/await の非 warp 化（Promise semantics はwarning付き未対応）
- console.log / Scratch の `say`, `wait`, `ask`
- `canvas2d(framebuffer, width, height)` の Pen 拡張による24-bit RGBピクセル描画

### 後続候補

- 完全な JavaScript coercion と prototype chain
- closure、generator、Proxy、Symbol
- DOM/Node API
- 非ローカル package import
- 複数 sprite への module 配置

## 検証

- IR snapshot
- block graph の参照整合性
- input shadow の型
- variable/list field の ID
- procedure prototype/call mutation
- ZIP 内の `project.json` と asset
- Math の radians/degrees 変換
- class/loop/import の代表例
