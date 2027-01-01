import amplify from "@aws-amplifygen3/adapter-vite";

export default {
  plugins: [
    amplify({
      headers: [
        {
          path: "/**",
          headers: { "content-security-policy": "frame-ancestors 'none'" },
        },
        { path: "/runtime-config.json", cacheControl: "no-store" },
      ],
    }),
  ],
};
