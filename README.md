# js2sb3

JavaScript の実用的なサブセットを、Scratch 3 で開いて読める `.sb3` に変換するコンパイラです。AST → Scratch-native IR → optimized IR → `project.json` → deterministic ZIP という構成です。

生成プロジェクトでは Stage を背景専用にし、コンパイルしたコードは `main` sprite に配置します。

## インストール

```sh
npm install
```

グローバルコマンドとして使う場合:

```sh
npm install -g js2sb3
```

## コンパイル

作業ディレクトリに `main.js` を置きます。

```js
const message = "Hello from js2sb3!";
say(message);
```

そのディレクトリで `js2sb3 build` を実行します。

```sh
js2sb3 build
```

`main.js` がコンパイルされ、`dist/project.sb3` が作成されます。`dist/` が存在しない場合は自動的に作成されます。

入力・出力を直接指定する場合:

```sh
js2sb3 build input.js -o output.sb3
```

IR や `project.json` も保存できます。

```sh
js2sb3 build \
  --emit-ir dist/project.ir.json \
  --project-json dist/project.json
```

主な build オプション:

```text
-o, --output <path>      出力 sb3
--emit-ir <path>         最適化後 IR を保存
--project-json <path>    project.json を保存
--no-optimize            IR 最適化を無効化
```

最適化は既定で有効です。二重否定や定数式・数値式を簡約し、`x = x + n`、
`x += n`、`x++` などを Scratch の `change [x] by (n)` に変換します。
また、同時に値を保持しないコンパイラ内部の一時変数は同じ Scratch 変数へ
安全にまとめ、生成プロジェクトの変数数を抑えます。単一の安定した値を返す
warp 実行時ヘルパーは評価回数を変えない場合だけ展開し、配列アクセスなどの
手続き呼び出しオーバーヘッドも削減します。

従来の直接入力形式も引き続き使用できます。

```sh
js2sb3 input.js -o output.sb3
```

package.json から実行する場合は、次の script を追加できます。

```json
{
  "scripts": {
    "build": "js2sb3 build"
  }
}
```

```sh
npm run build
```

## JavaScript API

Node.js からも利用できます。

```js
import {compileFile, compileSource} from "js2sb3";

await compileFile("input.js", {output: "output.sb3"});
const result = await compileSource("say(Math.sin(Math.PI / 2));");
```

`import` は相対パスの `.js` / `.mjs` ファイルをコンパイル時に結合します。npm package、DOM、Node.js API を Scratch 上で再現するものではありません。

## JavaScript 互換性

対応構文では、`&&` / `||` がbooleanではなくoperand値を返すこと、`??` と
optional chainingの短絡評価、文字列変数の `+` / `+=`、JavaScriptの
truthiness、`do...while`、`switch` fall-through、通常完了時の `finally`、
32-bit bitwise演算、`Array.prototype.push` を再現します。

一方、このコンパイラはECMAScriptエンジンではありません。closure、
generator、Promise、Proxy、Symbol、完全なprototype chain、DOM、Node.js API
などはまだ対象外です。未対応構文は可能な限りソース位置付きエラーにし、
近似動作を残す場合はwarningを返します。特に `async` / `await` はScratchの
非warp procedureとして同期的に実行され、Promiseは生成しません。

### Canvas 2D ピクセル描画

`canvas2d(framebuffer, width, height)` は、配列の各要素を24-bit RGBの1ピクセルとして Scratch の Pen 拡張で描画します。`canvas2d.render(...)` と `renderCanvas2D(...)` も同じ動作です。

```js
const framebuffer = [
  0xff0000, 0x00ff00,
  0x0000ff, 0xffffff
];

canvas2d(framebuffer, 2, 2);
```

Canvas の左上 `(0, 0)` は Scratch の `(-240, 180)` に変換されます。描画時は Pen の太さを1に設定し、各ピクセルについて Pen 色の設定、`go to x: y:`、`pen down`、`pen up` を実行します。Scratchのステージを超える右端・下端はクリップされます。幅と高さを省略した場合は `480`, `360` です。

Canvas 2D を使うプロジェクトでは、JavaScript配列の内部ストレージを複数のScratchリストへ自動分割します。これにより、RGBバッファなどがScratchの1リスト当たり200,000要素の上限を超えても停止しません。

## 詳細

設計と対応方針は [docs/PLAN.md](docs/PLAN.md)、保存形式は [docs/SB3_FORMAT.md](docs/SB3_FORMAT.md) を参照してください。
