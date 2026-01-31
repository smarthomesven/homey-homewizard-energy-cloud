'use strict';

const Homey = require('homey');
const WebSocket = require('ws');

module.exports = class MyDevice extends Homey.Device {

  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    this.log('MyDevice has been initialized');
    this.ws = null;
    this.reconnectTimeout = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 10;
    this.reconnectDelay = 5000; // 5 seconds
    this.messageId = 1;
    this.tokenRefreshInProgress = false;
    
    await this.connectWebSocket();
  }

  /**
   * Connect to WebSocket with token refresh handling
   */
  async connectWebSocket() {
    try {
      // Clear any existing connection
      if (this.ws) {
        this.ws.removeAllListeners();
        this.ws.close();
      }

      // Get or refresh token
      const token = await this.getValidToken();
      if (!token) {
        this.error('Failed to get valid token');
        this.scheduleReconnect();
        return;
      }

      this.log('Connecting to WebSocket...');
      this.ws = new WebSocket('wss://energy-app-ws.homewizard.com/ws/');
      
      this.ws.on('open', () => {
        this.log('Connected to WebSocket');
        this.homey.settings.set("awaitingResponse", true);
        this.reconnectAttempts = 0; // Reset reconnect attempts on successful connection
        
        // Send hello message
        this.sendMessage({
          type: 'hello',
          message_id: this.messageId++,
          compatibility: 5,
          os: 'android',
          source: 'nl.homewizard.android.energy',
          token: token,
          version: 'nl.homewizard.android.energy/1.25.9(124) Dalvik/2.1.0 (Linux; U; Android 12; sdk_gphone64_x86_64 Build/SE1A.220826.008)'
        });
      });

      this.ws.on('message', async (data) => {
        await this.handleMessage(data);
      });

      this.ws.on('error', (error) => {
        this.error('WebSocket error:', error.message);
      });

      this.ws.on('close', (code, reason) => {
        this.log(`WebSocket closed. Code: ${code}, Reason: ${reason}`);
        
        // Schedule reconnect
        this.scheduleReconnect();
      });

    } catch (error) {
      this.error('Error connecting to WebSocket:', error.message);
      this.scheduleReconnect();
    }
  }

  /**
   * Get a valid token, refreshing if necessary
   */
  async getValidToken() {
    try {
      let token = this.homey.settings.get('accessToken');
      const tokenExpiry = this.homey.settings.get('tokenExpiry');
      
      // Check if token is expired or about to expire (within 5 minutes)
      const now = Date.now();
      const isExpired = !tokenExpiry || (tokenExpiry - now) < 5 * 60 * 1000;
      
      // If no token or expired, try to refresh
      if (!token || isExpired) {
        this.log('Token missing or expired, attempting to refresh...');
        token = await this.refreshToken();
      }
      
      return token;
    } catch (error) {
      this.error('Error getting valid token:', error.message);
      return null;
    }
  }

  /**
   * Refresh the access token
   */
  async refreshToken() {
    // Prevent multiple simultaneous refresh attempts
    if (this.tokenRefreshInProgress) {
      this.log('Token refresh already in progress, waiting...');
      // Wait for the in-progress refresh to complete
      await this.waitForTokenRefresh();
      return this.homey.settings.get('accessToken');
    }

    // Check if another device is already refreshing (app-wide lock)
    const globalRefreshLock = this.homey.settings.get('tokenRefreshInProgress');
    if (globalRefreshLock) {
      this.log('Another device is refreshing token, waiting...');
      await this.waitForTokenRefresh();
      return this.homey.settings.get('accessToken');
    }

    try {
      // Set both local and global locks
      this.tokenRefreshInProgress = true;
      this.homey.settings.set('tokenRefreshInProgress', true);

      const email = this.homey.settings.get('email');
      const password = this.homey.settings.get('password');
      
      if (!email || !password) {
        throw new Error("Email or password not found in storage. Please re-pair the device.");
      }

      this.log('Refreshing access token...');
      const axios = require('axios');
      const basicAuth = "Basic " + Buffer.from(`${email}:${password}`).toString("base64");
      
      const response = await axios.get('https://api.homewizardeasyonline.com/v1/auth/account/token', {
        headers: {
          'Authorization': `${basicAuth}`
        }
      });

      if (response.data?.access_token) {
        const token = response.data.access_token;
        this.homey.settings.set('accessToken', token);
        
        // Store token expiry time (assuming 1 hour validity, adjust if known)
        const expiryTime = Date.now() + (60 * 60 * 1000); // 1 hour from now
        this.homey.settings.set('tokenExpiry', expiryTime);
        
        this.log('Access token refreshed successfully');
        return token;
      }
      
      throw new Error("No access token in response");
    } catch (error) {
      this.error('Error refreshing token:', error.message);
      throw error;
    } finally {
      // Release both locks
      this.tokenRefreshInProgress = false;
      this.homey.settings.set('tokenRefreshInProgress', false);
    }
  }

  /**
   * Wait for an in-progress token refresh to complete
   */
  async waitForTokenRefresh() {
    const maxWait = 30000; // 30 seconds max wait
    const checkInterval = 500; // Check every 500ms
    let waited = 0;

    while (waited < maxWait) {
      const globalLock = this.homey.settings.get('tokenRefreshInProgress');
      if (!globalLock && !this.tokenRefreshInProgress) {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, checkInterval));
      waited += checkInterval;
    }

    this.error('Timeout waiting for token refresh');
    throw new Error('Token refresh timeout');
  }

  /**
   * Schedule a WebSocket reconnection
   */
  scheduleReconnect() {
    // Clear any existing timeout
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
    }

    // Check if we've exceeded max attempts
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.error('Max reconnect attempts reached. Stopping reconnection.');
      this.setUnavailable('Connection lost. Please try repairing the device.').catch(this.error);
      return;
    }

    this.reconnectAttempts++;
    const delay = this.reconnectDelay * this.reconnectAttempts; // Exponential backoff
    
    this.log(`Scheduling reconnect attempt ${this.reconnectAttempts} in ${delay}ms`);
    
    this.reconnectTimeout = setTimeout(() => {
      this.connectWebSocket();
    }, delay);
  }

  /**
   * Send a message through WebSocket
   */
  sendMessage(message) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
      this.log('Sent message:', message.type);
    } else {
      this.error('WebSocket not open, cannot send message');
    }
  }

  /**
   * Handle incoming WebSocket messages
   */
  async handleMessage(data) {
    try {
      const parsed = JSON.parse(data);
      this.log('Received message type:', parsed.type);
      
      // Handle hello response
      if (this.homey.settings.get("awaitingResponse") === true) {
        this.log('Hello acknowledged, subscribing to device...');
        this.homey.settings.set("awaitingResponse", false);
        this.sendMessage({
          type: 'subscribe_device',
          device: this.getStoreValue('deviceId'),
          message_id: this.messageId++
        });
        
        // Set device as available
        this.setAvailable().catch(this.error);
      }
      // Handle device state updates
      else if (parsed.type === 'p1dongle') {
        const state = parsed.state;
        if (state.active_power_w !== undefined) {
          await this.setCapabilityValue('measure_power', state.active_power_w);
        }
      }
      // Handle JSON patches
      else if (parsed.type === 'json_patch') {
        if (parsed.patch && Array.isArray(parsed.patch)) {
          for (const patch of parsed.patch) {
            if (patch.path === '/state/active_power_w' && patch.value !== undefined) {
              await this.setCapabilityValue('measure_power', patch.value);
            }
          }
        }
      }
      // Handle errors
      else if (parsed.type === 'error') {
        this.error('Received error from server:', parsed);
        
        // If authentication error, refresh token and reconnect
        if (parsed.message && (
          parsed.message.includes("Authentication") || 
          parsed.message.includes("token") ||
          parsed.message.includes("Unauthorized")
        )) {
          this.log('Authentication error detected, refreshing token and reconnecting');
          
          try {
            await this.refreshToken();
            // Close WebSocket to trigger reconnect with new token
            if (this.ws) {
              this.ws.close();
            }
          } catch (error) {
            this.error('Failed to refresh token after auth error:', error.message);
            this.setUnavailable('Authentication failed. Please repair the device.').catch(this.error);
          }
        }
      }
    } catch (error) {
      this.error('Error handling message:', error.message);
    }
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  async onAdded() {
    this.log('MyDevice has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('MyDevice settings where changed');
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  async onRenamed(name) {
    this.log('MyDevice was renamed');
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    this.log('MyDevice has been deleted');
    
    // Clean up WebSocket connection
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
    }
    
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
    }
  }

};