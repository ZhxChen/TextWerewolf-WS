import { useEffect, useRef } from 'react'
import { io } from 'socket.io-client'
import { useAuthStore } from '../stores/useAuthStore'

// Events whose payload is forwarded to the page callback.
const PAYLOAD_EVENTS = [
  'refreshRoom',
  'refreshGame',
  'gameStart',
  'stageChange',
  'gameOver',
  'reStart',
  'roomClosed',
  'roomDeleted',
  'kicked',
  'roomNotice',
  'accountSessionRevoked',
  'chatMessage',
  'chatError',
  'timer',
  'wolfSelectionsUpdate',
  'predictorSelectionUpdate',
  'witchSelectionsUpdate',
  'voteSelectionsUpdate',
  'playerOnlineStatus'
]

export function useWebSocket(roomId, onMessage) {
  const socketRef = useRef(null)
  const token = useAuthStore((s) => s.token)
  // Keep a ref to onMessage so the socket effect never re-runs when the callback changes identity
  const onMessageRef = useRef(onMessage)
  useEffect(() => {
    onMessageRef.current = onMessage
  }, [onMessage])

  useEffect(() => {
    if (!roomId || !token) return undefined

    const socket = io('/', {
      auth: { token },
      query: { roomId },
      transports: ['websocket', 'polling']
    })

    socketRef.current = socket

    PAYLOAD_EVENTS.forEach((event) => {
      socket.on(event, (payload) => onMessageRef.current(event, payload))
    })

    socket.on('connect', () => {
      console.log('WS connected')
      onMessageRef.current('connect')
    })
    socket.on('disconnect', () => console.log('WS disconnected'))

    return () => {
      socket.disconnect()
    }
  }, [roomId, token])

  return socketRef
}
