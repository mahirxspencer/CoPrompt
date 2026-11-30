import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        dark: {
          900: "#0b0d11",
          850: "#101319",
          800: "#161b22",
          750: "#1b212b",
          700: "#212836",
          600: "#30394b",
          500: "#485368",
        },
        brand: {
          500: "#6366f1",
          600: "#4f46e5",
          700: "#4338ca",
        },
        whisper: {
          border: "#f59e0b",
          bg: "rgba(245, 158, 11, 0.05)",
          text: "#fbbf24",
        }
      },
      fontFamily: {
        sans: ["Inter", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "sans-serif"],
        mono: ["JetBrains Mono", "Fira Code", "monospace"],
      },
    },
  },
  plugins: [],
};
export default config;
