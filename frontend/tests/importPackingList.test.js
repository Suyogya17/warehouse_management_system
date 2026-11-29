import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "xlsx";
import { parseImportPackingList } from "../src/utils/importPackingList.js";

const workbookBytes = (rows, merges = []) => {
  const workbook = utils.book_new();
  const worksheet = utils.aoa_to_sheet(rows);
  worksheet["!merges"] = merges.map((range) => utils.decode_range(range));
  utils.book_append_sheet(workbook, worksheet, "Example packing list");
  return write(workbook, { bookType: "xlsx", type: "array" });
};

test("packing-list import preserves Excel dates, merges, zero quantities and weights", () => {
  const bytes = workbookBytes([
    [],
    [null, "SHIPPER 公司", "Supplier Shipping"],
    [null, 46322, "LOADING DATE 装车日期"],
    [null, 12, "TOTAL CTN 总件数"],
    ["S No. 流水号", "MODEL NO 型号", "DESCRIPTION 品名", "CTN 件数", "QTY/CTN 装箱数", "T QTY 总量", "UNIT 单位", "PRICE 价格", "AMOUNT 金额", "一件重量 （1 CTN KG", "总重量 （KG）", "NOTE 备注"],
    [1, "8081-5", "SLIPPER STRIP", 5, 10, 50, "PRS 双", 12, 600, 15, 75, "Blue"],
    [null, null, "SLIPPER SOLE", 5, 10, 50, null, null, 0, 15, 75],
    [2, null, "THREAD", 2, null, 0, null, null, 0, 20, 40],
    ["B", null, "LOADING CHARGE -- 装车费", null, null, null, null, null, 900],
    [null, null, "TOTAL -- 总计", 12, null, null, null, null, 1500, null, 190],
    [null, "NAMES FOR FREQUENT USE", "REFERENCE ITEM", 1, 1, 1],
  ], ["B6:B7"]);

  const draft = parseImportPackingList(bytes);
  assert.equal(draft.details.loading_date, "2026-10-27");
  assert.equal(draft.details.sender_name, "Supplier Shipping");
  assert.equal(draft.declaredCartons, 12);
  assert.equal(draft.declaredWeight, 190);
  assert.match(draft.details.notes, /LOADING CHARGE.*900/);
  assert.equal(draft.items.length, 3);
  assert.deepEqual(draft.items.map(({ source_row, article_code, unit, ordered_qty, total_weight_kg }) =>
    [source_row, article_code, unit, ordered_qty, total_weight_kg]), [
    [6, "8081-5", "pairs", 50, 75],
    [7, "8081-5", "pairs", 50, 75],
    [8, "", "", 0, 40],
  ]);
});

test("packing-list import rejects unrelated workbooks", () => {
  assert.throws(() => parseImportPackingList(workbookBytes([["Only an unrelated worksheet"]])), /headers could not be found/);
});
