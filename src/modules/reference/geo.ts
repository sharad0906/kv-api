import { PrismaService } from '../../common/prisma.service';
import { haversineKm } from '../../domain/search-rank';

/** Same radius search uses to map a position to a city (BR-01 availability follows the nearest city). */
export const NEAREST_CITY_KM = 60;

export async function resolveCity(prisma: PrismaService, lat: number, lng: number) {
  const cities = await prisma.cities.findMany({ where: { is_active: true } });
  const nearest = cities.map((c) => ({ c, d: haversineKm(lat, lng, Number(c.lat), Number(c.lng)) })).sort((a, b) => a.d - b.d)[0];
  if (!nearest) return { cityId: null as string | null, cityName: null as string | null, distanceKm: null as number | null, supported: false };
  return { cityId: nearest.c.id as string | null, cityName: nearest.c.name as string | null, distanceKm: Math.round(nearest.d * 10) / 10, supported: nearest.d <= NEAREST_CITY_KM };
}
