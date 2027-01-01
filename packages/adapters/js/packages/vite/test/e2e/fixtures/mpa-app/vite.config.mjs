import amplify from "@aws-amplifygen3/adapter-vite";

export default {
  appType: "mpa",
  plugins: [amplify()],
  build: {
    rollupOptions: {
      input: {
        main: "index.html",
        about: "about.html",
        docs: "docs/index.html",
      },
    },
  },
};
