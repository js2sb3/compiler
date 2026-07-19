import {strToU8, zipSync} from "fflate";

const FIXED_DATE = new Date("1980-01-01T00:00:00.000Z");

export const makeSb3Archive = ({project, assets}) => {
  const entries = {
    "project.json": [
      strToU8(JSON.stringify(project)),
      {mtime: FIXED_DATE}
    ]
  };
  for (const [name, contents] of assets) {
    entries[name] = [
      typeof contents === "string" ? strToU8(contents) : contents,
      {mtime: FIXED_DATE}
    ];
  }
  return Buffer.from(zipSync(entries, {level: 9}));
};
