export const onRequest: PagesFunction<PagesEnv> = ({ env, request }) =>
  env.SIGNALING.fetch(request);
