import { createToastStore } from "@zebra/core/client";

// Dedicated zGo toast store powered by @zebra/core/client
export const useToastStore = createToastStore({
  duration: 3500,
  maxToasts: 5,
});
