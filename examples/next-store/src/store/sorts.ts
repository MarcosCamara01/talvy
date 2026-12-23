export const PRODUCT_SORTS = ["price_asc", "price_desc", "rating_desc", "name_asc"] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];
