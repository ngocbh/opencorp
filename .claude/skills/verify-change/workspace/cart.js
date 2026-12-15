// Orders of 50 or more ship free.
const FREE_SHIPPING_FROM = 50
const SHIPPING = 4.5

export function total(items) {
  const sum = items.reduce((acc, item) => acc + item.price * item.quantity, 0)
  return sum > FREE_SHIPPING_FROM ? sum : sum + SHIPPING
}
