# js2sb3

JavaScript の実用的なサブセットを、Scratch 3 で開いて読める `.sb3` に変換するコンパイラです。AST → Scratch-native IR → optimized IR → `project.json` → deterministic ZIP という構成です。

生成プロジェクトでは Stage を背景専用にし、コンパイルしたコードは `main` sprite に配置します。

## install

```sh
npm install
```

## use

```sh
npx js2sb3 input.js -o output.sb3
npx js2sb3 input.js -o output.sb3 --emit-ir output.ir.json
npx js2sb3 input.js --project-json project.json
```

Node.js からも利用できます。

```js
import {compileFile, compileSource} from "js2sb3";

await compileFile("input.js", {output: "output.sb3"});
const result = await compileSource("say(Math.sin(Math.PI / 2));");
```

`import` は相対パスの `.js` / `.mjs` ファイルをコンパイル時に結合します。npm package、DOM、Node.js API を Scratch 上で再現するものではありません。

設計と対応方針は [docs/PLAN.md](docs/PLAN.md)、保存形式は [docs/SB3_FORMAT.md](docs/SB3_FORMAT.md) を参照してください。
