# Image dimensions fixture

Builds real NuxtImg components with the Amplify module and preset. The original
PNG is 1200 x 900 with a circle and cross for visual crop checks. The output test
checks both density URLs for snapped widths and unchanged controls over HTTP.

Build with `TEST_CUSTOM_SCREENS=1` to check a custom allowlist. Pass the same environment to `nuxt-image-dimensions.mjs`.
The local emulator passes images through; it does not resize them. Image output
dimensions and crops must be checked separately on the hosting service.
