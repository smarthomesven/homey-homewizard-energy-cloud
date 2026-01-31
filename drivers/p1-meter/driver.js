'use strict';

const Homey = require('homey');
const axios = require('axios');

module.exports = class MyDriver extends Homey.Driver {

  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    this.log('MyDriver has been initialized');
  }

  /**
   * Refresh the access token using stored credentials
   */
  async refreshAccessToken() {
    // Prevent multiple simultaneous refresh attempts
    const refreshInProgress = this.homey.settings.get('tokenRefreshInProgress');
    if (refreshInProgress) {
      this.log('Token refresh already in progress, waiting...');
      await this.waitForTokenRefresh();
      return this.homey.settings.get('accessToken');
    }

    try {
      // Set global lock
      this.homey.settings.set('tokenRefreshInProgress', true);

      const email = this.homey.settings.get('email');
      const password = this.homey.settings.get('password');
      
      if (!email || !password) {
        throw new Error("Email or password not found in storage. Please re-login.");
      }

      this.log('Refreshing access token...');
      const basicAuth = "Basic " + Buffer.from(`${email}:${password}`).toString("base64");
      const response = await axios.get('https://api.homewizardeasyonline.com/v1/auth/account/token', {
        headers: {
          'Authorization': `${basicAuth}`
        }
      });

      if (response.data?.access_token) {
        const token = response.data.access_token;
        this.homey.settings.set('accessToken', token);
        
        // Store token expiry time (assuming 1 hour validity)
        const expiryTime = Date.now() + (60 * 60 * 1000);
        this.homey.settings.set('tokenExpiry', expiryTime);
        
        this.log('Access token refreshed successfully');
        return token;
      }
      
      throw new Error("No access token in response");
    } catch (error) {
      this.error('Error refreshing token:', error.message);
      throw error;
    } finally {
      // Release lock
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
      const refreshInProgress = this.homey.settings.get('tokenRefreshInProgress');
      if (!refreshInProgress) {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, checkInterval));
      waited += checkInterval;
    }

    this.error('Timeout waiting for token refresh');
    throw new Error('Token refresh timeout');
  }

  /**
   * Make an authenticated API request with automatic token refresh
   */
  async authenticatedRequest(url, options = {}) {
    let token = this.homey.settings.get('accessToken');
    const tokenExpiry = this.homey.settings.get('tokenExpiry');
    
    // Check if token is expired or about to expire (within 5 minutes)
    const now = Date.now();
    const isExpired = !tokenExpiry || (tokenExpiry - now) < 5 * 60 * 1000;
    
    // Proactively refresh if expired
    if (!token || isExpired) {
      this.log('Token expired or missing, refreshing before request...');
      token = await this.refreshAccessToken();
    }
    
    try {
      const response = await axios.get(url, {
        ...options,
        headers: {
          ...options.headers,
          'Authorization': `Bearer ${token}`
        }
      });
      return response;
    } catch (error) {
      // If we get a 401, try refreshing the token once
      if (error.response && error.response.status === 401) {
        this.log('Got 401 error, attempting to refresh token...');
        const newToken = await this.refreshAccessToken();
        
        // Retry the request with the new token
        const response = await axios.get(url, {
          ...options,
          headers: {
            ...options.headers,
            'Authorization': `Bearer ${newToken}`
          }
        });
        return response;
      }
      throw error;
    }
  }

  async onPair(session) {
    session.setHandler("showView", async (viewId) => {
      if (viewId === 'select_link') {
        try {
          const loggedIn = this.homey.settings.get('loggedIn');
          const token = this.homey.settings.get('accessToken');
          if (loggedIn) {
            if (!token) {
              throw new Error("Token not found in storage.");
            }
            const response = await this.authenticatedRequest('https://homes.api.homewizard.com/locations');
            const homes = response.data;
            if (homes.length === 1) {
              this.homey.settings.set('selectedLinkId', homes[0].id);
              await session.showView('list_devices');
            } else {
              return;
            }
          }
        } catch (error) {
          throw new Error("Error while checking Links: " + error.message);
        }
      } else if (viewId === 'login') {
        try {
          const loggedIn = this.homey.settings.get('loggedIn');
          if (loggedIn) {
            await session.showView('select_link');
          }
        } catch (error) {
          throw new Error("Error while checking login status in storage: " + error.message);
        }
      }
    });

    session.setHandler("getLinks", async (data) => {
      try {
        const token = this.homey.settings.get('accessToken');
        if (!token) {
          throw new Error("Token not found in storage.");
        }
        const response = await this.authenticatedRequest('https://homes.api.homewizard.com/locations');
        const homes = response.data;
        if (homes.length === 0) {
          return { error: "nolinks" };
        }
        return {
          links: homes.map(home => ({
            id: home.id,
            endpoint: "test",
            name: home.name
          }))
        };
      } catch (error) {
        throw new Error("Error while fetching links: " + error.message);
      }
    });

    session.setHandler("login", async (data) => {
      try {
        const email = data.email;
        const password = data.password;
        if (!data.email || !data.password) {
          return false;
        }
        const basicAuth = "Basic " + Buffer.from(`${email}:${password}`).toString("base64");
        const response = await axios.get('https://api.homewizardeasyonline.com/v1/auth/account/token', {
          headers: {
            'Authorization': `${basicAuth}`
          }
        });
        if (response.data?.access_token) {
          const token = response.data.access_token;
          this.homey.settings.set('accessToken', token);
          
          // Store token expiry time
          const expiryTime = Date.now() + (60 * 60 * 1000);
          this.homey.settings.set('tokenExpiry', expiryTime);
        }
        // Store credentials for token refresh
        this.homey.settings.set('email', email);
        this.homey.settings.set('password', password);
        this.homey.settings.set('loggedIn', true);
        await session.showView('select_link');
        return true;
      } catch (error) {
        if (error.response && error.response.status === 401) {
          return false;
        }
        throw new Error("Error during API key check: " + error.message);
      }
    });

    session.setHandler("selected", async (data) => {
      try {
        const id = data.id;
        const endpoint = data.endpoint;
        if (!id || !endpoint) {
          return false;
        }
        this.homey.settings.set('selectedLinkId', id);
        this.homey.settings.set('selectedLinkEndpoint', endpoint);
        await session.showView('list_devices');
        return true;
      } catch (error) {
        throw new Error("Error during link selection: " + error.message);
      }
    });

    session.setHandler("list_devices", async () => {
      try {
        return await this.onPairListDevices();
      } catch (error) {
        throw new Error("Error while fetching devices: " + error.message);
      }
    });
  }

  async onRepair(session, device) {
    session.setHandler("login", async (data) => {
      try {
        const email = data.email;
        const password = data.password;
        if (!data.email || !data.password) {
          return false;
        }
        const basicAuth = "Basic " + Buffer.from(`${email}:${password}`).toString("base64");
        const response = await axios.get('https://api.homewizardeasyonline.com/v1/auth/account/token', {
          headers: {
            'Authorization': `${basicAuth}`
          }
        });
        if (response.data?.access_token) {
          const token = response.data.access_token;
          this.homey.settings.set('accessToken', token);
          
          // Store token expiry time
          const expiryTime = Date.now() + (60 * 60 * 1000);
          this.homey.settings.set('tokenExpiry', expiryTime);
        }
        this.homey.settings.set('email', email);
        this.homey.settings.set('password', password);
        this.homey.settings.set('loggedIn', true);
        
        // Trigger all devices to reconnect with new token
        const devices = this.getDevices();
        for (const device of devices) {
          if (device.connectWebSocket) {
            this.log('Triggering reconnect for device:', device.getName());
            device.connectWebSocket().catch(err => {
              this.error('Error reconnecting device:', err);
            });
          }
        }
        
        await session.done();
        return true;
      } catch (error) {
        if (error.response && error.response.status === 401) {
          return false;
        }
        throw new Error("Error during API key check: " + error.message);
      }
    });
  }

  mapDeviceData(device, homeId) {
    return {
      name: device.name,
      data: {
        id: device.id,
      },
      store: {
        homeId: homeId,
        id: device.id,
        deviceId: device.device_id
      },
    };
  }

  /**
   * onPairListDevices is called when a user is adding a device
   * and the 'list_devices' view is called.
   * This should return an array with the data of devices that are available for pairing.
   */
  async onPairListDevices() {
    try {
      const id = this.homey.settings.get('selectedLinkId');
      if (!id) {
        return [];
      }
      
      const homeResponse = await this.authenticatedRequest('https://homes.api.homewizard.com/locations');
      
      const home = homeResponse.data.find(h => h.id === id);
      if (!home) {
        return [];
      }
      const devices = home.devices.filter(d => d.type === "p1dongle");
      
      if (devices.length === 0 || !devices) {
        return [];
      }
      
      return devices.map(device => this.mapDeviceData(device, home.id));
    } catch (error) {
      this.error('Error in onPairListDevices:', error.message);
      return [];
    }
  }

};