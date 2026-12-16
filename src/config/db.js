import dns from 'node:dns'

import mongoose from 'mongoose'

import { env } from './env.js'

let connectionPromise = null
let dnsConfigured = false

function configureSrvDns(uri) {
  if (dnsConfigured || !String(uri).startsWith('mongodb+srv://') || env.dnsServers.length === 0) return
  dns.setServers(env.dnsServers)
  dnsConfigured = true
}

export function connectDatabase(uri = env.mongodbUri) {
  if (!connectionPromise) {
    configureSrvDns(uri)
    connectionPromise = mongoose
      .connect(uri, { serverSelectionTimeoutMS: 5000 })
      .catch((error) => {
        // Allow the startup retry loop to make a fresh attempt after transient
        // DNS, network, or Atlas availability failures.
        connectionPromise = null
        throw error
      })
  }
  return connectionPromise
}

export async function disconnectDatabase() {
  await mongoose.disconnect()
  connectionPromise = null
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === 1
}

export function getDbName() {
  return mongoose.connection.name ?? null
}

export function registerConnectionListeners() {
  mongoose.connection.on('error', (error) => {
    // eslint-disable-next-line no-console
    console.error('[db] MongoDB connection error:', error.message)
  })
  mongoose.connection.on('disconnected', () => {
    // eslint-disable-next-line no-console
    console.warn('[db] MongoDB disconnected')
  })
  mongoose.connection.on('connected', () => {
    // eslint-disable-next-line no-console
    console.info(`[db] Connected to MongoDB (${mongoose.connection.name})`)
  })
}
