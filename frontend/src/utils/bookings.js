const expiryFormatter = new Intl.DateTimeFormat("en-NP", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Kathmandu",
});

export const formatBookingExpiry = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : `${expiryFormatter.format(date)} Nepal time`;
};

export const getBookingStatus = (booking, now = Date.now()) =>
  booking.status === "ACTIVE" && Date.parse(booking.expires_at) <= now ? "EXPIRED" : booking.status;

export const bookingProductLabel = (product) =>
  [product.article_code || product.name, product.color, product.size].filter(Boolean).join(" · ");

export const bookingErrorMessage = (error) => {
  const shortages = error.data?.shortages;
  return shortages?.length
    ? shortages.map(({ product_name, requested, available }) => `${product_name}: requested ${requested} pairs, ${available} available.`).join(" ")
    : error.message || "Could not update this booking.";
};
