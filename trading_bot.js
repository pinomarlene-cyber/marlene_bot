import { GSwap, PrivateKeySigner } from "@gala-chain/gswap-sdk";
import dotenv from "dotenv";
import { WebSocketServer } from 'ws';

dotenv.config();

// Configuration
let GALA_QUANTITY_TO_SELL = 1; // Default quantity, can be updated from UI
const GALA_PRICE_THRESHOLD = 0.018;
const GALA_TOKEN_KEY = "GALA|Unit|none|none";
const GUSDC_TOKEN_KEY = "GUSDC|Unit|none|none";
const UPDATE_INTERVAL_MS = 5000;
const WEBSOCKET_PORT = 8080;

// Validate environment variables
if (!process.env.WALLET_PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY === "YOUR_WALLET_PRIVATE_KEY") {
    console.error("Error: WALLET_PRIVATE_KEY is not set. Please update your .env file.");
    process.exit(1);
}
if (!process.env.WALLET_ADDRESS || process.env.WALLET_ADDRESS === "YOUR_WALLET_ADDRESS") {
    console.error("Error: WALLET_ADDRESS is not set. Please update your .env file.");
    process.exit(1);
}

let botStatus = "Idle";
let botInterval = null;
let currentGalaPrice = null;
let currentGalaBalance = null;

const wss = new WebSocketServer({ port: WEBSOCKET_PORT });

// GalaSwap SDK setup
const gSwap = new GSwap({
    signer: new PrivateKeySigner(process.env.WALLET_PRIVATE_KEY),
});

// Helper functions from provided code
const getTokensPrices = async (token0, token1) => {
    const response = await fetch(`${process.env.API_URL}/v1/trade/price-multiple`, {
        method: "POST",
        body: JSON.stringify({ tokens: [token0, token1] }),
        headers: {
            "Content-Type": "application/json",
        },
    });
    const data = await response.json();
    if (data?.error) {
        return { success: false, message: data.error };
    }
    return { success: true, data: data?.data };
};

const getTokenBalance = async (token) => {
    const response = await fetch(
        `${process.env.API_URL}/user/token-list?address=${process.env.WALLET_ADDRESS}&page=1&limit=1&search=${token}`
    );
    const data = await response.json();
    if (data?.error) {
        return { success: false, message: data.error };
    }
    return { success: true, data: data?.data?.token[0]?.quantity };
};


/**
 * Sends a message to all connected WebSocket clients.
 * @param {object} message - The message object to send.
 */
const broadcastStatus = (message) => {
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(message));
        }
    });
};

/**
 * The core trading bot logic.
 */
const monitorAndSwap = async () => {
    console.log("Checking GALA price...");
    botStatus = "Monitoring price...";

    try {
        await GSwap.events.connectEventSocket();
        
        const tokensPricesResponse = await getTokensPrices(
            GALA_TOKEN_KEY.replaceAll("|", "$"),
            GUSDC_TOKEN_KEY.replaceAll("|", "$")
        );
        const galaBalanceResponse = await getTokenBalance(GALA_TOKEN_KEY.split("|")[0]);

        if (!tokensPricesResponse.success || !galaBalanceResponse.success) {
            console.log("Error fetching data, retrying...");
            botStatus = "Error fetching data...";
            broadcastStatus({ status: botStatus });
            return;
        }

        const [price] = tokensPricesResponse.data;
        const balance = galaBalanceResponse.data || 0;

        currentGalaPrice = price;
        currentGalaBalance = balance;

        console.log(`Current GALA price: $${currentGalaPrice}`);
        console.log(`Current GALA balance: ${currentGalaBalance}`);

        botStatus = `Price: $${currentGalaPrice} | Balance: ${currentGalaBalance}`;
        broadcastStatus({ 
            price: currentGalaPrice, 
            balance: currentGalaBalance, 
            status: botStatus,
            quantity: GALA_QUANTITY_TO_SELL
        });

        if (price > GALA_PRICE_THRESHOLD && balance >= GALA_QUANTITY_TO_SELL) {
            console.log(`Price ($${price}) is higher than threshold ($${GALA_PRICE_THRESHOLD}). Swapping ${GALA_QUANTITY_TO_SELL} GALA...`);
            botStatus = "Executing trade...";
            broadcastStatus({ status: botStatus });

            // Stop the interval to prevent further checks
            clearInterval(botInterval);

            // Quote how much $GUSDC you can get for N GALA
            const quote = await gSwap.quoting.quoteExactInput(
                GALA_TOKEN_KEY,
                GUSDC_TOKEN_KEY,
                GALA_QUANTITY_TO_SELL
            );

            // Execute a swap using the fee tier from the quote
            const transaction = await gSwap.swaps.swap(
                GALA_TOKEN_KEY,
                GUSDC_TOKEN_KEY,
                quote.feeTier,
                {
                    exactIn: GALA_QUANTITY_TO_SELL,
                    amountOutMinimum: quote.outTokenAmount.multipliedBy(0.95), // 5% slippage
                },
                process.env.WALLET_ADDRESS
            );

            console.log("Swap transaction submitted:", transaction.transactionId);
            botStatus = `Transaction submitted. ID: ${transaction.transactionId}`;
            broadcastStatus({ status: botStatus });

            // Wait for transaction to complete
            const result = await transaction.wait();
            console.log(`Swap transaction completed successfully: https://swap.gala.com/explore-balance/${result.Data?.poolHash}`);
            botStatus = "Trade successful! Bot has stopped.";
            broadcastStatus({ status: botStatus });

            process.exit(0); // Stop the script after a successful trade
        } else {
            console.log("Conditions not met. Retrying in 5 seconds.");
        }
    } catch (error) {
        console.error("An error occurred during the bot run:", error);
        botStatus = "Error: " + error.message;
        broadcastStatus({ status: botStatus });
    }
};

// WebSocket server setup
wss.on('connection', ws => {
    console.log('Client connected to WebSocket.');
    
    // Send initial status to the new client
    ws.send(JSON.stringify({
        price: currentGalaPrice,
        balance: currentGalaBalance,
        status: botStatus,
        quantity: GALA_QUANTITY_TO_SELL
    }));

    ws.on('message', message => {
        try {
            const data = JSON.parse(message);
            if (data.type === 'update_quantity') {
                const newQuantity = parseFloat(data.quantity);
                if (!isNaN(newQuantity) && newQuantity > 0) {
                    GALA_QUANTITY_TO_SELL = newQuantity;
                    console.log(`Updated quantity to sell: ${GALA_QUANTITY_TO_SELL}`);
                    broadcastStatus({
                        status: `Quantity updated to ${GALA_QUANTITY_TO_SELL}.`,
                        quantity: GALA_QUANTITY_TO_SELL
                    });
                }
            }
        } catch (error) {
            console.error("Failed to parse message:", error);
        }
    });

    ws.on('close', () => {
        console.log('Client disconnected.');
    });

    ws.on('error', error => {
        console.error('WebSocket error:', error);
    });
});

console.log("Starting trading bot...");
botInterval = setInterval(monitorAndSwap, UPDATE_INTERVAL_MS);
