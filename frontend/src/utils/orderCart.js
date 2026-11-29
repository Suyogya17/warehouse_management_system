export const itemsFromCart = (cart) => cart.map((item) => {
  const pairsPerCarton = Number(item.product?.inner_boxes_per_outer_box || 0);
  const orderBy = item.orderBy || (pairsPerCarton > 0 ? "cartons" : "pairs");
  const quantity = Number(item.qty_ordered ?? 1);
  return {
    finished_good_id: item.finished_good_id,
    qty_ordered: orderBy === "cartons" && pairsPerCarton > 0 ? quantity * pairsPerCarton : quantity,
  };
});
