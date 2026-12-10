# Base image
FROM node:22-alpine

# Working directory
WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy source code
COPY . .

# The app listens on PORT (Railway sets it); 5000 is its default (index.js).
EXPOSE 5000

# Start the server
CMD ["npm", "start"]
