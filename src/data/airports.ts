import rawAirports from "./airports.json";

export interface Airport {
  code: string;
  city: string;
  name: string;
  country: string;
}

type AirportTuple = [string, string, string, string];

/**
 * Complete global list of 5,746 national and international IATA airports.
 */
export const AIRPORTS: Airport[] = (rawAirports as AirportTuple[]).map(
  ([code, city, name, country]) => ({
    code,
    city,
    name,
    country,
  })
);
