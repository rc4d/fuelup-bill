import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { getCityPrice } from "../petrol-price-parser.server";

export const getPetrolPrice = createServerFn({ method: "GET" })
  .inputValidator(z.object({ city: z.string().min(1) }))
  .handler(async ({ data }) => {
    return getCityPrice(data.city);
  });
