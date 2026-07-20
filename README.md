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

設計と対応方針は [docs/PLAN.md](docs/PLAN.md)、保存形式は [docs/SB3_FORMAT.md](docs/SB3_FORMAT.md) を参照してください。
