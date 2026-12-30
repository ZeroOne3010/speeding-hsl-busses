import { BskyAgent, RichText } from "@atproto/api";
import { VehicleData } from "../types";
import { getLocalDate } from "../stats";

type BlueskyOptions = {
  username: string;
  password: string;
};

export const createPassingPostText = (message: string, vehicleData: VehicleData): RichText => {
  const date = getLocalDate(vehicleData.observations[0].timestamp * 1000).replace(/-/g, "");
  const richText = new RichText({ text: message + "\n#PuksunBussit_" + date });
  richText.detectFacetsWithoutResolution();
  return richText;
};

export const initializeBlueskySink = async ({ username, password }: BlueskyOptions) => {
  const bskyAgent = new BskyAgent({ service: "https://bsky.social" });
  await bskyAgent.login({ identifier: username, password });

  return {
    publish: async ({ message, chartBuffer, vehicleData }: { message: string; chartBuffer: Buffer; vehicleData: VehicleData }): Promise<string> => {
      const upload = await bskyAgent.uploadBlob(chartBuffer, { encoding: "image/png" });
      const altText = `Bussin ${vehicleData.line} (${vehicleData.operatorName} auto ${vehicleData.vehicleNumber}) nopeuskäyrä ja Eskolantien kartta, jolla näkyvät mittauspisteet, ajosuunta, pysäkit ja suojatiet. ${vehicleData.observations.length} mittauspistettä.`;
      const richText = createPassingPostText(message, vehicleData);
      const post = await bskyAgent.post({
        text: richText.text,
        facets: richText.facets,
        embed: {
          $type: "app.bsky.embed.images",
          images: [{ image: upload.data.blob, alt: altText }]
        }
      });
      const maxObservedSpeed = vehicleData.observations.reduce(
        (max, observation) => (observation.speed > max ? observation.speed : max),
        0
      );

      const BLUESKY_LIKE_SPEED_THRESHOLD: number = 50;
      if (maxObservedSpeed >= BLUESKY_LIKE_SPEED_THRESHOLD) {
        try {
          await bskyAgent.like(post.uri, post.cid);
        } catch (error) {
          console.error(`Failed to like post ${post.uri}:`, error);
        }
      }
      return post.uri.split("/").pop()!;
    },
    publishChartFailure: async ({ message, vehicleData }: { message: string; vehicleData: VehicleData }): Promise<string> => {
      const richText = createPassingPostText(message + " (Nopeuskäyrän muodostus epäonnistui. 🪲)", vehicleData);
      const post = await bskyAgent.post({ text: richText.text, facets: richText.facets });
      return post.uri.split("/").pop()!;
    }
  };
};
