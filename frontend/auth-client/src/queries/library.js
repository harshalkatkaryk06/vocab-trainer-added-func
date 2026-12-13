import { useQuery } from "@tanstack/react-query";
import { getLibrary } from "../api/words";

export const libraryQueryKey = (userId, params) =>
  params === undefined ? ["library", userId] : ["library", userId, params];

export function useLibrary(userId, params) {
  return useQuery({
    queryKey: libraryQueryKey(userId, params),
    queryFn: async ({ signal }) => {
      const response = await getLibrary({ params, signal });
      if (!response.data.success) {
        throw new Error(response.data.message || "Could not load your library.");
      }
      return response.data;
    },
    enabled: Boolean(userId),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    placeholderData: (previousData) => previousData,
  });
}
